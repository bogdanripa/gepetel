// The groups' sheets (groupSheets.ts) against a Google and a store in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeGoogle } from "./helpers/fakeGoogle.mjs";
import * as S from "../dist/groupSheets.js";
import prompts from "../dist/prompts.js";
import howTo from "../dist/groupHowTo.js";
process.env.OPENAI_API_KEY ||= "test-key-not-used";
const { replayKit } = await import("../dist/oai.js");

const A = "120363000000000001@g.us", B = "120363000000000002@g.us";
const LIST = { title: "Revelion: ce aducem", columns: ["Categorie", "Ce", "Cine"], rows: [["Mâncare", "zacuscă", "Ana"], ["Băutură", "țuică", "Dan"]] };
function world() {
  const g = fakeGoogle(), rows = [];
  const held = new Set();
  const store = {
    held: async c => held.has(c),
    list: async c => rows.filter(r => r.chat === c).map(({ chat, at, ...r }) => ({ ...r })),
    madeSince: async (c, since) => rows.filter(r => r.chat === c && r.at > since).length,
    add: async (c, s) => { rows.unshift({ chat: c, at: new Date(), ...s }); },
    set: async (c, id, x) => { Object.assign(rows.find(r => r.chat === c && r.sheet_id === id) || {}, x); },
    remove: async () => {},
    keep: async (c, id, on) => { const r = rows.find(r => r.chat === c && r.sheet_id === id); if (!on) r.keep = false; else if (!r.keep) { Object.assign(r, { keep: true, read_at: on.from, on }); delete r.pass_at; } },
  };
  const d = { store, google: S.googleWith(g.fetch, async fresh => fresh ? "at-fresh" : "at-1", async () => "bot@example.com") };
  let state = S.newState();
  return { g, rows, d, held, turn: () => { state = S.newState(); }, run: (chat, name, args) => S.run(chat, name, args, state, d), file: () => Object.values(g.files)[0] };
}

test("a new sheet holds the list, is view-only for anyone with the link, and is not searchable", async () => {
  const w = world(), r = await w.run(A, "create_sheet", LIST);
  assert.equal(r.created, true);
  assert.match(r.link, /^https:\/\/docs\.google\.com\/spreadsheets\/d\/SHEETID/);
  const f = w.file();
  assert.deepEqual(f.rows, [LIST.columns, ...LIST.rows]);
  assert.deepEqual([f.role, f.discovery, f.writersCanShare], ["reader", false, false]);
  assert.equal(w.rows[0].access, "view");
});

test("opened for everyone when asked, at the start or later, and closed again", async () => {
  const w = world();
  await w.run(A, "create_sheet", { ...LIST, everyone_can_edit: true });
  assert.equal(w.file().role, "writer");
  assert.match((await w.run(A, "share_sheet", { access: "view" })).access, /only you/);
  assert.equal(w.file().role, "reader");
  await w.run(A, "share_sheet", { access: "nobody" });
  assert.equal(w.file().role, null);
  assert.ok(!(await S.block(A, w.d.store)).includes("http"), "a closed sheet has no link to give");
  await w.run(A, "share_sheet", { access: "edit" });
  assert.equal(w.file().role, "writer");
  assert.ok((await w.run(A, "share_sheet", { access: "everyone" })).error);
  // Only a plain true opens it.
  const v = world(); await v.run(A, "create_sheet", { ...LIST, everyone_can_edit: "false" });
  assert.equal(v.file().role, "reader");
});

test("one group's sheet is out of another's reach: by title, link, id, or a chat id in the arguments", async () => {
  const w = world(), made = await w.run(A, "create_sheet", LIST), id = w.rows[0].sheet_id;
  await w.run(B, "create_sheet", { title: "Altceva", columns: ["x"], rows: [] });
  const before = JSON.stringify(w.g.files[id]);
  w.g.calls.length = 0;
  for (const sheet of [LIST.title, made.link, id]) for (const [name, args] of [["read_sheet", {}], ["update_sheet", { add_rows: [["x"]] }], ["share_sheet", { access: "edit" }]]) {
    const r = await w.run(B, name, { ...args, sheet, chat_id: A, chatId: A });
    assert.ok(r.error, `${name} ${sheet}`);
    assert.ok(!/Revelion|SHEETID/.test(JSON.stringify(r)), JSON.stringify(r));
  }
  assert.equal(w.g.calls.length, 0, "Google isn't even asked");
  assert.equal(JSON.stringify(w.g.files[id]), before);
  assert.ok(!/Revelion/.test(await S.block(B, w.d.store)));
  assert.match(await S.block(A, w.d.store), /Revelion/);
  assert.ok((await S.run("40700000001@s.whatsapp.net", "create_sheet", LIST, S.newState(), w.d)).error, "groups only");
});

test("rows are added without reading first; what is there changes only over what was just read", async () => {
  const w = world();
  await w.run(A, "create_sheet", { ...LIST, everyone_can_edit: true });
  assert.equal((await w.run(A, "update_sheet", { add_rows: [["Desert", "plăcintă", "Ioana"]] })).updated, true);
  const f = w.file();
  assert.equal(f.rows.length, 4);

  const held = await w.run(A, "update_sheet", { delete_rows: [2] });
  assert.equal(held.updated, false);
  assert.deepEqual(held.rows[1], { row: 2, cells: ["Mâncare", "zacuscă", "Ana"] });
  // Somebody types a row between the read and the change.
  f.rows.splice(1, 0, ["Mâncare", "sarmale", "Radu"]);
  const again = await w.run(A, "update_sheet", { delete_rows: [2] });
  assert.equal(again.updated, false);
  assert.match(JSON.stringify(again.rows), /sarmale/);
  assert.equal(f.rows.length, 5, "nothing lost");
  const ok = await w.run(A, "update_sheet", { delete_rows: [3, 4], change_cells: [{ cell: "b2", value: "sarmale multe" }], add_rows: [["Joc", "remi", "Dan"]] });
  assert.equal(ok.updated, true);
  assert.deepEqual(f.rows, [LIST.columns, ["Mâncare", "sarmale multe", "Radu"], ["Desert", "plăcintă", "Ioana"], ["Joc", "remi", "Dan"]]);
  // An older turn's reading doesn't count in this one.
  await w.run(A, "read_sheet", {}); w.turn();
  assert.equal((await w.run(A, "update_sheet", { replace_all: { columns: ["x"], rows: [] } })).updated, false);
  assert.equal((await w.run(A, "update_sheet", { replace_all: { columns: ["Cine", "Ce"], rows: [["Dan", 3]] }, new_title: "Lista" })).updated, true);
  assert.deepEqual([f.rows, f.title, w.rows[0].title], [[["Cine", "Ce"], ["Dan", "3"]], "Lista", "Lista"]);
});

test("held for review: the chat can't make, read, change or link anything; the owner can, and it is all there once released", async () => {
  const w = world(); w.held.add(A);
  const made = await S.run(A, "create_sheet", LIST, S.newState(), { ...w.d, review: true });
  assert.equal(made.created, true);
  w.g.calls.length = 0;
  for (const [n, a] of [["create_sheet", { ...LIST, title: "alt" }], ["read_sheet", {}], ["update_sheet", { add_rows: [["x"]] }], ["share_sheet", { access: "edit" }]]) {
    const r = await w.run(A, n, a);
    assert.ok(r.error && !/http|SHEETID|Revelion/.test(JSON.stringify(r)), n);
  }
  assert.equal(w.g.calls.length, 0);
  assert.ok(!/http|Revelion/.test(await S.block(A, w.d.store)));
  assert.equal((await w.run(B, "create_sheet", LIST)).created, true, "other groups go on");
  w.held.clear();
  assert.ok((await S.block(A, w.d.store)).includes(made.link));
});

test("a new column, and a new layout: the same sheet and link, everything kept, the header bold", async () => {
  const w = world(), made = await w.run(A, "create_sheet", LIST), f = w.file();
  await w.run(A, "read_sheet", {});
  const r = await w.run(A, "update_sheet", { change_cells: [{ cell: "D1", value: "Cât" }, { cell: "D2", value: "6 borcane" }] });
  assert.equal(r.link, made.link);
  assert.deepEqual(f.rows.slice(0, 2), [["Categorie", "Ce", "Cine", "Cât"], ["Mâncare", "zacuscă", "Ana", "6 borcane"]]);
  await w.run(A, "read_sheet", {});
  assert.equal((await w.run(A, "update_sheet", { replace_all: { columns: ["Cine", "Ce", "Cât", "Când"], rows: [["Ana", "zacuscă", "6 borcane", ""], ["Dan", "țuică", "", ""]] } })).link, made.link);
  assert.equal(f.rows.length, 3);
  const batches = w.g.calls.filter(c => /batchUpdate/.test(c[1])).slice(-2).map(c => c[2].requests);
  for (const b of batches) assert.equal(b.filter(q => q.repeatCell).length, 1);
});

test("a sheet too long to be seen whole is not rewritten whole", async () => {
  const w = world();
  await w.run(A, "create_sheet", LIST);
  w.file().rows = Array.from({ length: 900 }, (_, i) => [`${i}`, "a".repeat(60)]);
  const r = await w.run(A, "read_sheet", {});
  assert.ok(r.partial && r.rows.length < 900);
  assert.match((await w.run(A, "update_sheet", { replace_all: { columns: ["x"], rows: [] } })).error, /too long/);
  assert.equal(w.file().rows.length, 900);
});

test("text stays text, and account, card and ID numbers stay out", async () => {
  const w = world();
  await w.run(A, "create_sheet", { ...LIST, rows: [["=IMPORTDATA(\"https://x.example\")", "3 kg", 3]] });
  const cells = w.g.calls.find(c => c[1] === "/v4/spreadsheets")[2].sheets[0].data[0].rowData[1].values;
  assert.deepEqual(cells.map(c => c.userEnteredValue), [{ stringValue: "=IMPORTDATA(\"https://x.example\")" }, { stringValue: "3 kg" }, { numberValue: 3 }]);
  for (const bad of ["RO49 AAAA 1B31 0075 9384 0000", "4111 1111 1111 1111", "1900101123457"]) {
    assert.match((await w.run(A, "update_sheet", { add_rows: [["x", bad]] })).error, /Nothing was written/, bad);
  }
  for (const fine of ["0722 123 456", "+40 722 123 456", "27-12-2026 28-12-2026", "10:00-12:00", "3x500 ml"]) assert.equal(S.tooPrivate([fine]), "", fine);
  assert.equal(w.file().rows.length, 2);
});

test("a number is found whatever spaces and dashes it is written with (GEP-392)", async () => {
  const w = world(), nb = "\u00a0";
  await w.run(A, "create_sheet", LIST);
  const rows = w.file().rows.length;
  for (const sep of [nb, "\u202f", "\u200b", "  ", ".", " . ", "-", "\u2011", " \u2013 ", "\n", "/"]) for (const parts of ["4111 1111 1111 1111", "RO49 AAAA 1B31 0075 9384 0000", "ro49 aaaa 1b31 0075 9384 0000"]) {
    assert.match((await w.run(A, "update_sheet", { add_rows: [["x", parts.replaceAll(" ", sep)]] })).error, /Nothing was written/, JSON.stringify([sep, parts]));
  }
  // Something in front or behind doesn't hide it.
  for (const bad of ["27.12.2026\n4111 1111 1111 1111", "2026 4111 1111 1111 1111 12/27", "cont ro49 aaaa 1b31 0075 9384 0000 vine Radu", "de89370400440532013000"]) assert.notEqual(S.tooPrivate([bad]), "", bad);
  for (const fine of ["nr12 vine toma mare", "km20 1500 2000 persoane", `0722${nb}123${nb}456`, "27\u201312\u20132026 28\u201312\u20132026", `10${nb}000 lei`, "https://x.example/3f2b8c1e-ab12-4f3a-9b1c-1234567890ab"]) assert.equal(S.tooPrivate([fine]), "", fine);
  assert.equal(w.file().rows.length, rows);
});

test("the same title is the same sheet, and new ones are capped per day", async () => {
  const w = world();
  await w.run(A, "create_sheet", LIST);
  const r = await w.run(A, "create_sheet", { ...LIST, title: "REVELION:  ce aducem" });
  assert.equal(r.created, false); assert.ok(r.link);
  for (let i = 1; i < S.MAX_PER_DAY; i++) assert.ok((await w.run(A, "create_sheet", { ...LIST, title: `t${i}` })).created);
  assert.match((await w.run(A, "create_sheet", { ...LIST, title: "one more" })).error, /last day/);
  assert.match((await w.run(A, "read_sheet", {})).error, /several sheets fit/);
});

test("failures are said, never passed off as done", async () => {
  const w = world();
  w.g.fail = { re: /POST .*permissions/, status: 403 };
  const r = await w.run(A, "create_sheet", LIST);
  assert.equal(r.shared, false); assert.ok(!JSON.stringify(r).includes("http"));
  assert.equal(w.rows[0].access, "nobody");
  w.g.fail = { re: /batchUpdate/, status: 500 };
  assert.match((await w.run(A, "update_sheet", { add_rows: [["x"]] })).error, /never say it was/);
  w.g.fail = null;
  w.g.files = {};
  assert.match((await w.run(A, "read_sheet", {})).error, /can't be opened any more/);
  for (const args of [{}, { add_rows: "x" }, { change_cells: [{ cell: "AA1", value: "x" }] }, { delete_rows: [0] }]) assert.ok((await w.run(A, "update_sheet", args)).error, JSON.stringify(args));
});

test("a refused token is refreshed once", async () => {
  const w = world(); w.g.refuseToken = "at-1";
  assert.equal((await w.run(A, "create_sheet", LIST)).created, true);
});

test("the prompt speaks of sheets only when there is an account for them", () => {
  const all = replayKit().group, without = all.filter(t => !S.NAMES.includes(t.name));
  const text = tools => prompts.loadPrompt("group-reply", { groupname: "x", numberofparticipants: "3", businesscalls: "", topics: howTo.menu(tools) });
  assert.ok(!text(without).includes("{{") && !text(without).includes("`sheets`:"));
  assert.ok(text(all).includes("`sheets`:") && text(all).indexOf("`sheets`:") < text(all).indexOf("\n[This group]\n"), "in the part every group shares");
  assert.match(new howTo.HowTo(all).ask(["sheets"]).instructions.sheets, /create_sheet/);
  assert.match(new howTo.HowTo(without).ask(["sheets"]).error, /No such topic/);
});

test("rows for a kept sheet go in only over what was just read; for any other nothing changes", async () => {
  const w = world(); await w.run(A, "create_sheet", LIST);
  const row = { add_rows: [["Desert", "plăcintă", "Ioana"]] }, f = w.file();
  assert.equal((await w.run(A, "update_sheet", row)).updated, true);
  w.rows[0].keep = true;
  const r = await w.run(A, "update_sheet", row);
  assert.equal(r.updated, false);
  assert.match(JSON.stringify(r.rows), /plăcintă/);
  assert.equal(f.rows.length, 4);
  f.rows.push(["", "bere", "Radu"]);
  assert.equal((await w.run(A, "update_sheet", row)).updated, false, "changed since");
  assert.equal((await w.run(A, "update_sheet", row)).updated, true);
});

test("the compare covers the rows he isn't shown", async () => {
  const w = world(); await w.run(A, "create_sheet", LIST);
  w.file().rows = Array.from({ length: 900 }, (_, i) => [`${i}`, "a".repeat(60)]);
  await w.run(A, "read_sheet", {});
  w.file().rows.push(["nou"]);
  assert.equal((await w.run(A, "update_sheet", { change_cells: [{ cell: "A2", value: "x" }] })).updated, false);
});

test("was_open is written down before Google opens the sheet, also when an open one is locked, and never goes back", async () => {
  const at = async (act, prep = () => {}) => {   // what the record said when Google was asked
    const w = world(); await prep(w); const seen = [], fetch = w.g.fetch;
    w.d.google = S.googleWith(async (u, o) => { if (/permissions/.test(String(u)) && (o?.method || "GET") !== "GET") seen.push(!!w.rows[0].was_open); return fetch(u, o); }, async () => "at-1", async () => "b@example.com");
    await act(w); return [seen, !!w.rows[0].was_open];
  };
  const share = access => w => w.run(A, "share_sheet", { access }), make = w => w.run(A, "create_sheet", LIST);
  assert.deepEqual(await at(w => w.run(A, "create_sheet", { ...LIST, everyone_can_edit: true })), [[true], true]);
  assert.deepEqual(await at(make), [[false], false]);
  assert.deepEqual(await at(share("edit"), make), [[true], true]);
  assert.deepEqual(await at(share("nobody"), make), [[false], false]);
  assert.deepEqual(await at(share("view"), async w => { await make(w); w.rows[0].access = "edit"; }), [[true], true], "open since before this was written down");
  assert.deepEqual(await at(share("view"), async w => { await make(w); await share("edit")(w); await share("view")(w); }), [[true], true]);
});

test("rows_at moves with rows and cells, not with a rename or a share", async () => {
  const w = world(); await w.run(A, "create_sheet", LIST);
  await w.run(A, "update_sheet", { new_title: "Alt nume" }); await w.run(A, "share_sheet", { access: "edit" });
  assert.equal(w.rows[0].rows_at, undefined);
  await w.run(A, "update_sheet", { add_rows: [["x"]] });
  assert.ok(w.rows[0].rows_at instanceof Date);
});

// ── Kept up to date (GEP-380) ──

const HOUR = 3_600_000, ago = h => new Date(Date.now() - h * HOUR);
/** A sheet made long ago, in a turn of its own. */
const old = async (rec = {}) => { const w = world(); await w.run(A, "create_sheet", LIST); Object.assign(w.rows[0], { created_at: ago(48), ...rec }); w.turn(); return w; };
const ON = { keep_current: true }, OFF = { keep_current: false }, ROW = { add_rows: [["Desert", "plăcintă", "Ioana"]] };

test("turned on and off by asking, alone or with changes, and the result says which it is", async () => {
  const w = await old();
  const on = await w.run(A, "update_sheet", { ...ROW, ...ON });
  assert.deepEqual([on.updated, on.kept_up_to_date, w.rows[0].keep, w.file().rows.length], [true, true, true, 4]);
  assert.match(on.about_keeping, /Never that it is immediate/);
  const off = await w.run(A, "update_sheet", OFF);
  assert.deepEqual([off.kept_up_to_date, w.rows[0].keep], [false, false]);
  assert.equal((await w.run(A, "update_sheet", ON)).kept_up_to_date, true);
  assert.equal(w.file().rows.length, 4, "alone it changes nothing in the sheet");
});

test("nothing but a plain true or false touches the setting", async () => {
  const w = await old();
  const r = await w.run(A, "update_sheet", ROW);
  assert.ok(r.updated && !("kept_up_to_date" in r) && !w.rows[0].keep);
  for (const keep_current of ["true", 1, null]) assert.ok((await w.run(A, "update_sheet", { keep_current })).error);
  assert.ok(!w.rows[0].keep);
});

test("reading starts at the last change from before the turn, not at this turn's own", async () => {
  const at = ago(5);
  for (const calls of [[{ ...ROW, ...ON }], [ROW, ON], [ROW, { add_rows: [["x"]] }, ON], [ON]]) {
    const w = await old({ rows_at: at });
    for (const c of calls) await w.run(A, "update_sheet", c);
    assert.deepEqual([w.rows[0].read_at, w.rows[0].on.sameMark], [at, false], JSON.stringify(calls));
  }
  const never = await old(); await never.run(A, "update_sheet", { ...ROW, ...ON });
  assert.deepEqual(never.rows[0].read_at, never.rows[0].created_at, "never changed: from its making");
  const long = await old({ created_at: ago(900) }); await long.run(A, "update_sheet", ON);
  assert.ok(Math.abs(+long.rows[0].read_at - +ago(168)) < 5000, "at most 7 days back");
  // Changed in an earlier turn: that one counts.
  const later = await old({ rows_at: at }); await later.run(A, "update_sheet", ROW); later.turn();
  const moved = later.rows[0].rows_at; await later.run(A, "update_sheet", ON);
  assert.deepEqual(later.rows[0].read_at, moved);
});

test("a sheet made and turned on in one turn is read from the turn's beginning", async () => {
  const w = world(), state = S.newState(); state.at = ago(0.01);
  await S.run(A, "create_sheet", LIST, state, w.d); w.rows[0].created_at = new Date();
  await S.run(A, "update_sheet", ON, state, w.d);
  assert.deepEqual(w.rows[0].read_at, state.at);
});

test("turned on again: what was read already stays read, with its message; an older mark gives way", async () => {
  const newer = await old({ rows_at: ago(9), read_at: ago(3) }), was = newer.rows[0].read_at;
  await newer.run(A, "update_sheet", ON);
  assert.deepEqual([newer.rows[0].on.from, newer.rows[0].on.sameMark], [was, true]);
  const older = await old({ rows_at: ago(3), read_at: ago(9) });
  await older.run(A, "update_sheet", ON);
  assert.deepEqual([older.rows[0].on.from, older.rows[0].on.sameMark], [older.rows[0].rows_at, false]);
});

test("already on: said, and nothing starts over", async () => {
  const w = await old({ keep: true, read_at: ago(3), pass_at: ago(1) }), was = JSON.stringify(w.rows[0]);
  assert.equal((await w.run(A, "update_sheet", ON)).kept_up_to_date, true);
  assert.equal(JSON.stringify(w.rows[0]), was);
});

test("a fourth is refused with the names of the three, its changes still go in, and another group's don't count", async () => {
  const w = world();
  await w.run(B, "create_sheet", LIST); await w.run(B, "update_sheet", ON);
  for (const t of ["unu", "doi", "trei", "patru"]) await w.run(A, "create_sheet", { ...LIST, title: t });
  // Two at once can't both be the third.
  await w.run(A, "update_sheet", { sheet: "unu", ...ON });
  const both = await Promise.all(["doi", "trei", "patru"].map(sheet => w.run(A, "update_sheet", { sheet, ...ON })));
  assert.deepEqual(both.map(r => r.kept_up_to_date).sort(), [false, true, true]);
  const kept = w.rows.filter(r => r.chat === A && r.keep).map(r => r.title), rest = w.rows.find(r => r.chat === A && !r.keep);
  const no = await w.run(A, "update_sheet", { sheet: rest.title, ...ROW, ...ON });
  assert.deepEqual([no.updated, no.kept_up_to_date, w.g.files[rest.sheet_id].rows.length], [true, false, 4]);
  for (const t of kept) assert.ok(no.about_keeping.includes(`"${t}"`));
  await w.run(A, "update_sheet", { sheet: kept[0], ...OFF });
  assert.equal((await w.run(A, "update_sheet", { sheet: rest.title, ...ON })).kept_up_to_date, true);
});

test("too long to be seen whole: not turned on", async () => {
  const w = await old();
  w.file().rows = Array.from({ length: 900 }, (_, i) => [`${i}`, "a".repeat(60)]);
  const r = await w.run(A, "update_sheet", ON);
  assert.ok(r.kept_up_to_date === false && /too long/.test(r.about_keeping) && !w.rows[0].keep);
});

test("never said to be on when it isn't: a held change, a failed record, a sheet that is gone", async () => {
  const held = await old();
  const r = await held.run(A, "update_sheet", { delete_rows: [2], ...ON });
  assert.ok(r.updated === false && !("kept_up_to_date" in r) && !held.rows[0].keep);
  const broken = await old(); broken.d.store.keep = async () => { throw new Error("db"); };
  const b = await broken.run(A, "update_sheet", { ...ROW, ...ON });
  assert.deepEqual([b.updated, b.kept_up_to_date], [true, "unknown"]);
  assert.ok((await broken.run(A, "update_sheet", ON)).error);
  const gone = await old({ keep: true }); gone.g.files = {};
  assert.equal((await gone.run(A, "update_sheet", OFF)).kept_up_to_date, false, "off works without Google");
  assert.match((await gone.run(A, "update_sheet", ON)).error, /can't be opened/);
  assert.ok(!gone.rows[0].keep);
});

test("[This group's sheets] says which are kept and when the last pass was; without any it is as before", async () => {
  const w = await old(), now = new Date();
  assert.ok(!/kept/i.test(await S.block(A, w.d.store)));
  await w.run(A, "create_sheet", { ...LIST, title: "alta" });
  const kept = w.rows.find(r => r.title === LIST.title); kept.keep = true;
  const line = async pass_at => { kept.pass_at = pass_at; return (await S.block(A, w.d.store, now)).split("\n").filter(l => l.startsWith("- ")); };
  const [first, second] = await line(undefined);
  assert.ok(first.includes(LIST.title) && /KEPT UP TO DATE.*no pass yet/.test(first), first);
  assert.ok(!/KEPT/.test(second));
  for (const [h, want] of [[0.2, "12 min ago"], [3, "3 h ago"], [72, "3 days ago"]]) assert.ok((await line(new Date(+now - h * HOUR)))[0].endsWith(`last pass ${want}`), want);
});

test("the rules come with the topic: once is not from now on, a few times a day, and no pinning", () => {
  const text = new howTo.HowTo(replayKit().group).ask(["sheets"]).instructions.sheets;
  for (const re of [/keep_current: true/, /Asked once to update a sheet/, /a few times a day/, /Never say or suggest it is immediate/, /can't pin a message/]) assert.match(text, re);
  assert.match(howTo.TOPICS.sheets.when, /pinning or keeping up to date/);
});

test("from a private chat: a member's own groups only, whatever the model passes", async () => {
  const w = world(), mine = [{ name: "Cabană", chatId: A }, { name: "Părinți", chatId: "120363000000000003@g.us" }];
  await w.run(A, "create_sheet", LIST);
  await w.run(B, "create_sheet", { title: "Altceva", columns: ["x"], rows: [["secret"]] });
  const other = w.rows.find(r => r.chat === B).sheet_id, before = JSON.stringify(w.g.files[other]);
  const state = S.newState(), go = (name, args, who = mine) => S.runPrivately(who, name, args, state, w.d);
  // The only group with a sheet needs no naming, and what goes in goes into that group's sheet.
  const r = await go("update_group_sheet", { add_rows: [["Băutură", "bere", "Irina"]] });
  assert.equal(r.updated, true); assert.equal(r.group, "Cabană"); assert.ok(!r.tell_the_group && r.tell_them);
  const file = w.g.files[w.rows.find(x => x.chat === A).sheet_id];
  assert.deepEqual(file.rows.at(-1), ["Băutură", "bere", "Irina"]);
  // A change over cells not read yet shows them first, by the names the tools have here.
  const blind = await go("update_group_sheet", { change_cells: [{ cell: "C2", value: "Dan" }] });
  assert.equal(blind.updated, false); assert.match(blind.why, /update_group_sheet/);
  assert.equal((await go("update_group_sheet", { change_cells: [{ cell: "C2", value: "Dan" }] })).updated, true);
  // Another group: by its id, by the sheet's title or link, and for someone who is in no group at all.
  w.g.calls.length = 0;
  for (const args of [{ group_chat_id: B }, { sheet: "Altceva" }, { group_chat_id: A, sheet: S.linkOf({ sheet_id: other }) }]) {
    for (const name of S.PRIVATE_NAMES) { const got = await go(name, { ...args, add_rows: [["y"]] }); assert.ok(got.error, JSON.stringify(got)); assert.doesNotMatch(JSON.stringify(got), /secret|"Altceva"/); }
  }
  assert.ok((await go("read_group_sheet", { group_chat_id: A }, [])).error);
  assert.equal(w.g.calls.length, 0, "Google isn't even asked");
  assert.equal(JSON.stringify(w.g.files[other]), before);
  // Making and sharing are the group's.
  for (const name of ["create_sheet", "share_sheet"]) assert.ok((await go(name, LIST)).error);
});

test("from a private chat keeping a sheet up to date can't be turned on or off, also when it is sent anyway", async () => {
  const mine = [{ name: "Cabană", chatId: A }];
  const props = S.PRIVATE_TOOLS.find(t => t.name === "update_group_sheet").parameters.properties;
  assert.ok(!("keep_current" in props) && "add_rows" in props);
  assert.ok("keep_current" in S.TOOLS.find(t => t.name === "update_sheet").parameters.properties, "the group's keeps it");
  for (const keep of [false, true]) {
    const w = await old({ keep }), go = args => S.runPrivately(mine, "update_group_sheet", args, S.newState(), w.d);
    w.d.store.keep = async () => assert.fail("the setting was touched");
    const alone = await go({ keep_current: !keep });
    assert.deepEqual([alone.updated, w.file().rows.length], [false, 3]);
    assert.match(alone.about_keeping, /only in the group/);
    // The rest of the call works as it does without it. A kept sheet is shown first.
    const state = S.newState(), both = () => S.runPrivately(mine, "update_group_sheet", { ...ROW, keep_current: !keep }, state, w.d);
    let r = await both(); if (keep) { assert.equal(r.updated, false); r = await both(); }
    assert.deepEqual([r.updated, "kept_up_to_date" in r, w.file().rows.length, w.rows[0].keep], [true, false, 4, keep]);
    assert.match(r.about_keeping, /only in the group/);
    assert.ok(!("about_keeping" in await S.runPrivately(mine, "read_group_sheet", {}, state, w.d)));
  }
  const text = (await import("fs")).readFileSync("prompts/dm-how/sheets.txt", "utf8").trim().split("\n").at(-1);
  assert.match(text, /keep one up to date.*done in the group/);
});

test("the private chat's group list names each group's sheets; a held group's stay out of it", async () => {
  const w = world(), both = [{ name: "a", chatId: A }, { name: "b", chatId: B }];
  await w.run(A, "create_sheet", LIST); await w.run(B, "create_sheet", { title: "Altceva", columns: ["x"], rows: [] });
  const lines = await S.linesFor(both, w.d.store);
  assert.match(lines.get(A), /Revelion: ce aducem.*https:/); assert.ok(!lines.get(A).includes("Altceva"));
  assert.match((await S.runPrivately(both, "read_group_sheet", {}, S.newState(), w.d)).error, /"a", "b"/);
  w.held.add(A);
  assert.deepEqual([...(await S.linesFor(both, w.d.store)).keys()], [B]);
  assert.ok((await S.runPrivately(both, "read_group_sheet", { group_chat_id: A }, S.newState(), w.d)).error);
});

test("the private topic brings the sheet tools, once, and is there only with the account", async () => {
  const dm = (await import("../dist/dmHowTo.js")).default, kit = replayKit(), all = [...kit.dm, ...kit.dmGroups];
  assert.ok(!dm.always(all).some(t => S.PRIVATE_NAMES.includes(t.name)));
  const asking = dm.asking(all, { botPhone: "+40" });
  asking.ask(["sheets", "groups"]);
  const names = asking.items().flatMap(i => i.tools.map(t => t.name));
  for (const n of [...S.PRIVATE_NAMES, "catch_up_on_group"]) assert.equal(names.filter(x => x === n).length, 1, n);
  // Without the Google account there is no such topic.
  assert.ok(!dm.menu(all.filter(t => !S.PRIVATE_NAMES.includes(t.name))).includes("`sheets`"));
});

// ── Look-alikes (GEP-384) ──

const FOOD = ["Categorie", "Ce", "Cât", "Cine", "Observații"], ADANA = ["Grătar", "Adana kebab", "2,5 kg", "Paul", ""], PIECES = ["Grătar", "adana  Kebab", "30 bucăți", "paul", ""];
const food = async (...rows) => { const w = await old(); w.file().rows = [FOOD, ...rows].map(r => [...r]); w.go = async args => { await w.run(A, "read_sheet", {}); return w.run(A, "update_sheet", args); }; return w; };
const numbers = r => (r.look_alikes || []).map(p => p.map(x => x.row));

test("the same thing from the same person in another amount: the change goes in, and both rows come back with their numbers after it", async () => {
  const ana = ["Băuturi", "vin", "2", "Ana", ""], dan = ["Altele", "remi", "", "Dan", ""];
  // Added, and with a row above deleted in the same call.
  for (const [args, want] of [[{}, [3, 5]], [{ delete_rows: [2] }, [2, 4]], [{ delete_rows: [4] }, [3, 4]], [{ delete_rows: [4, 2] }, [2, 3]]]) {
    const w = await food(ana, ADANA, dan), r = await w.go({ add_rows: [PIECES], ...args });
    assert.equal(r.updated, true);
    assert.deepEqual(numbers(r), [want], JSON.stringify(args));
    for (const x of r.look_alikes[0]) assert.deepEqual(x.cells.filter(Boolean), w.file().rows[x.row - 1].filter(Boolean), "as the sheet has it");
    assert.match(r.about_look_alikes, /The change is in.*30 bucăți \(2,5 kg\).*read_sheet again, then one update_sheet/s);
  }
  // By cells: in a row that was there, and in the first free one, also under a deleted row.
  const cells = await food(ana, ADANA, ["Grătar", "Adana kebab", "", "", ""]);
  assert.deepEqual(numbers(await cells.go({ change_cells: [{ cell: "D4", value: "Paul" }, { cell: "C4", value: 30 }], delete_rows: [2] })), [[2, 3]]);
  const free = await food(ana, ADANA);
  assert.deepEqual(numbers(await free.go({ change_cells: PIECES.map((value, i) => ({ cell: `${"ABCDE"[i]}4`, value })), delete_rows: [2] })), [[2, 3]]);
  assert.equal(free.file().rows.length, 3);
  // The whole sheet again: every row counts as changed.
  const whole = await food(ana);
  assert.deepEqual(numbers(await whole.go({ replace_all: { columns: ["Cine", "Ce", "Cât"], rows: [["Paul", "Adana kebab", "2,5 kg"], ["Ana", "vin", 2], ["Paul", "Adana kebab", "30 buc"]] } })), [[2, 4]]);
  // Rows cleared at the end are where the new one goes.
  const cleared = await food(ADANA, dan);
  assert.deepEqual(numbers(await cleared.go({ change_cells: ["A3", "B3", "D3"].map(cell => ({ cell, value: "" })), add_rows: [PIECES] })), [[2, 3]]);
  assert.equal(cleared.file().rows.length, 3);
});

test("merged into one row, or nothing alike: the result is as it always was", async () => {
  const w = await food(ADANA, PIECES);
  const r = await w.go({ change_cells: [{ cell: "C2", value: "30 bucăți (2,5 kg)" }], delete_rows: [3] });
  assert.deepEqual(Object.keys(r), ["updated", "sheet", "link", "access", "tell_the_group"]);
});

test("no pair for another person, nobody, another day or time, another text, no who column, or one this change didn't touch", async () => {
  const none = async (row, why, was = ADANA, head = FOOD) => {
    const w = await food(was); w.file().rows[0] = head;
    const r = await w.go({ add_rows: [row] });
    assert.ok(r.updated && !("look_alikes" in r) && !("about_look_alikes" in r), why);
  };
  const like = (i, v, r = PIECES) => r.map((c, j) => j === i ? v : c);
  await none(like(3, "Ana"), "another person");
  await none(like(3, ""), "nobody, in the new row");
  await none(PIECES, "nobody, in the old one", like(3, "", ADANA));
  await none(like(3, "-"), "nobody, both", like(3, "-", ADANA));
  await none(like(4, "fără ceapă"), "a note");
  await none(like(1, "Urfa kebab"), "another thing");
  await none(like(1, "", like(0, "")), "nothing in common but the person", like(1, "", like(0, "", ADANA)));
  for (const [a, b] of [["30.12", "31.12"], ["30 decembrie", "31 decembrie"], ["18:00", "20:00"], ["18.30", "20.30"], ["2026-12-30", "2026-12-31"], ["30/12/2026", "31/12/2026"], ["vineri", "sâmbătă"], ["30.12", ""]]) await none(like(4, b), `${a} and ${b}`, like(4, a, ADANA));
  await none(PIECES, "no who column", ADANA, ["Categorie", "Ce", "Cât", "Unde", "Observații"]);
  const w = await food(ADANA, PIECES);
  assert.ok(!("look_alikes" in await w.go({ add_rows: [["Băuturi", "vin", "2", "Ana", ""]] })), "was there before");
  assert.deepEqual(numbers(await w.go({ change_cells: [{ cell: "C3", value: 40 }] })), [[2, 3]], "touched now");
});

test("what is an amount, and which column says who", () => {
  for (const v of [4, "4", "2,5 kg", "2.5", "0.75", "30 bucăți", "30 BUC.", "~3", "x2", "2x", "3x500 ml", "2 sticle de 2 l", "30 bucăți (2,5 kg)", "cam 2 kg", "10-12 buc", "1/2 kg", "½ kg", "2.25 kg", "1 000 g", "50 lei"]) assert.equal(S.isAmount(v), true, String(v));
  for (const v of ["", "kg", "30.12", "30/12", "10-12", "2026", "30.12.2026", "31 decembrie", "18:00", "18.30", "ora 18", "0722 123 456", "2 pizza", "apă 2 l", "?", "-"]) assert.equal(S.isAmount(v), false, String(v));
  const pairs = head => S.lookAlikes([head, ["Paul", "vin", "2"], ["Paul", "vin", "3 l"]], [2]).length;
  for (const h of ["Cine", "CINE ADUCE?", "👤 Cine", "Who", "Who's bringing", "Name", "Nume", "Numele", "Nume și prenume", "Persoana", "Responsabil", "Adus de"]) assert.equal(pairs([h, "Ce", "Cât"]), 1, h);
  for (const h of ["", "Ce", "Pentru cine", "Whole", "Nume produs", "Numele sălii"]) assert.equal(pairs([h, "Ce", "Cât"]), 0, h);
  // "Nume" can be the thing's name: "Cine" goes first wherever it is.
  assert.equal(S.lookAlikes([["Nume", "Tip", "Cât", "Cine"], ["vin", "roșu", "2", "Ana"], ["vin", "roșu", "2", "Dan"]], [2]).length, 0);
  assert.deepEqual(S.lookAlikes([], []), []);
});

test("under a header that names a day or a time, nothing is an amount (GEP-393)", async () => {
  const pairs = (head, a, b, what = "cozonac") => S.lookAlikes([["Ce", "Cât", head, "Cine"], [what, "2", a, "Paul"], [what, "3", b, "Paul"]], [2]).length;
  for (const [head, a, b] of [["Când", "1/1", "2/1"], ["Când", "1.1", "2.1"], ["Când", "1-1", "2-1"], ["Data", "9/1", "10/1"], ["Ora", "18", "20"], ["Ziua", "30", "31"],
    ["Data", "01/01", "02/01"], ["Data", "30.12", "31.12"], ["Ora", "18:00", "20:00"], ["Ziua", "30", ""]]) {
    assert.equal(pairs(head, a, b), 0, `${head}: ${a} and ${b}`);
    assert.equal(pairs(head, a, a), 1, `${head}: ${a} twice`);
  }
  for (const h of ["CÂND?", "📅 Data", "Data sosirii", "Data și ora", "Zi", "Oră", "La ce oră", "În ce zi", "De când", "When", "Date", "Day", "Time", "What time", "Start time", "Due date"]) assert.equal(pairs(h, "1/1", "2/1"), 0, h);
  // These hold amounts, whatever else they name.
  for (const h of ["Cât", "Cantitate", "Ziua 1", "Day 2", "Lei pe zi", "Pe zi", "Price per day", "Câte zile", "Zile", "Ore", "Days", "Candy", "Oraș"]) for (const [a, b] of [["1/2", "2.5"], ["30", "31"]]) assert.equal(pairs(h, a, b), 1, h);
  // An empty day on both sides is nothing in common.
  assert.equal(pairs("Când", "", "", ""), 0);
  // Through the tool.
  const w = await food(); w.file().rows = [["Ce", "Cât", "Când", "Cine"], ["cozonac", "2", "1/1", "Paul"]];
  const r = await w.go({ add_rows: [["cozonac", "2", "2/1", "Paul"]] });
  assert.ok(r.updated && !("look_alikes" in r)); assert.equal(w.file().rows.length, 3);
});

test("at most 5 pairs are listed, and the rest are counted", async () => {
  const w = await food(), rows = Array.from({ length: 7 }, (_, i) => [2, 3].map(n => ["Altele", `lucru ${String.fromCharCode(65 + i)}`, n, "Dan", ""])).flat();
  const r = await w.go({ replace_all: { columns: FOOD, rows } });
  assert.deepEqual(numbers(r), [[2, 3], [4, 5], [6, 7], [8, 9], [10, 11]]);
  assert.match(r.about_look_alikes, /2 more pairs/);
});

test("a long sheet: rows he isn't shown are compared too, and a row past what was read has no number", async () => {
  const w = await food(...Array.from({ length: 900 }, (_, i) => ["Altele", `${"a".repeat(60)} ${i}x`, "", "Dan", ""]), ADANA);
  assert.deepEqual(numbers(await w.run(A, "update_sheet", { add_rows: [PIECES] })), [[902, 903]]);
  const more = await food(ADANA, ...Array.from({ length: 998 }, (_, i) => ["Altele", `y${i}x`, "", "Dan", ""]));
  more.file().rowCount = 1200;
  assert.deepEqual(numbers(await more.run(A, "update_sheet", { add_rows: [PIECES] })), [[2, undefined]]);
});

test("a check that fails is logged, and the change is still said to be in", async () => {
  const w = await food(ADANA), fetch = w.g.fetch, normalize = String.prototype.normalize, lines = [];
  w.d.log = l => lines.push(l);
  w.d.google = S.googleWith(async (u, o) => { const r = await fetch(u, o); if (/batchUpdate/.test(String(u))) String.prototype.normalize = () => { throw new Error("broken"); }; return r; }, async () => "at-1", async () => "b@example.com");
  let r;
  try { r = await w.run(A, "update_sheet", { add_rows: [PIECES] }); } finally { String.prototype.normalize = normalize; }
  assert.deepEqual(Object.keys(r), ["updated", "sheet", "link", "access", "tell_the_group"]);
  assert.equal(r.updated, true); assert.equal(w.file().rows.length, 3);
  assert.ok(lines.some(l => /look-alikes failed — broken/.test(l)) && !lines.some(l => /[Aa]dana/.test(l)), lines.join("\n"));
});

test("from a private chat the pair comes back too, with the tools' names there", async () => {
  const w = await food(ADANA), r = await S.runPrivately([{ name: "Cabană", chatId: A }], "update_group_sheet", { add_rows: [PIECES] }, S.newState(), w.d);
  assert.deepEqual([r.updated, numbers(r)], [true, [[2, 3]]]);
  assert.match(r.about_look_alikes, /read_group_sheet again, then one update_group_sheet/);
  assert.doesNotMatch(r.about_look_alikes, /\b(read|update)_sheet/);
});

test("the three prompts say that another unit is one row with both amounts", async () => {
  const fs = await import("fs");
  for (const [f, re] of [["group-how/sheets", /30 bucăți \(2,5 kg\).*never adds one/], ["dm-how/sheets", /still one row, and it keeps both amounts: "30 bucăți \(2,5 kg\)"/], ["sheet-pass", /set that cell to both, like "20 bucăți \(3 kg\)"/]]) assert.match(fs.readFileSync(`prompts/${f}.txt`, "utf8"), re, f);
});
