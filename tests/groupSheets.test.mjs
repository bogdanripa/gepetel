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
