// The big name days, who celebrates, and the one note a group gets (nameDays.ts).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import n from "../dist/nameDays.js";

const on = (year, month, day) => n.nameDayOn({ year, month, day });

describe("the calendar", () => {
  test("the fixed ones", () => {
    assert.equal(on(2026, 11, 30).saint, "Sfântul Andrei");
    assert.equal(on(2026, 12, 6).saint, "Sfântul Nicolae");
    assert.equal(on(2027, 1, 7).saint, "Sfântul Ioan");
    assert.equal(on(2027, 5, 21).saint, "Sfinții Constantin și Elena");
    assert.equal(on(2027, 8, 15).saint, "Sfânta Maria");
    assert.equal(on(2027, 11, 8).saint, "Sfinții Mihail și Gavriil");
    assert.equal(on(2026, 12, 27).saint, "Sfântul Ștefan");
  });
  test("an ordinary day is nobody's: only the days nearly everyone keeps", () => {
    for (const [m, d] of [[11, 29], [12, 1], [2, 14], [9, 8], [3, 3]]) assert.equal(on(2026, m, d), null, `${m}-${d}`);
  });
  test("Orthodox Easter, from which Palm Sunday is counted", () => {
    assert.deepEqual(n.orthodoxEaster(2026), { year: 2026, month: 4, day: 12 });
    assert.deepEqual(n.orthodoxEaster(2027), { year: 2027, month: 5, day: 2 });
    assert.deepEqual(n.orthodoxEaster(2019), { year: 2019, month: 4, day: 28 });
    assert.deepEqual(n.orthodoxEaster(2024), { year: 2024, month: 5, day: 5 });
    assert.equal(on(2026, 4, 5).saint, "Floriile");
    assert.equal(on(2027, 4, 25).saint, "Floriile");
    assert.equal(on(2026, 4, 12), null, "Easter itself is not a name day");
  });
  test("Saint George is 23 April, moved to the Monday after Easter when it falls in Holy Week", () => {
    assert.equal(on(2026, 4, 23).saint, "Sfântul Gheorghe");
    assert.equal(on(2024, 4, 23).saint, "Sfântul Gheorghe", "before Holy Week: stays");
    assert.equal(on(2019, 4, 23), null, "Holy Tuesday in 2019");
    assert.equal(on(2019, 4, 29).saint, "Sfântul Gheorghe");
  });
});

describe("who celebrates", () => {
  const andrei = on(2026, 11, 30);
  test("any word of the name as a phone saved it, diacritics or not", () => {
    const members = ["Popescu Andrei", "andreea m", "Andra 🌸", "Dan", "ANDREI", "Ana-Maria", "Andrada Ionescu"];
    assert.deepEqual(n.celebrants(members, andrei), ["Popescu Andrei", "andreea m", "Andra 🌸", "ANDREI", "Andrada Ionescu"]);
    assert.deepEqual(n.celebrants(["Ştefan", "Ștefania Pop", "Stefan cel Mare"], on(2026, 12, 27)), ["Ştefan", "Ștefania Pop", "Stefan cel Mare"]);
    assert.deepEqual(n.celebrants(["Ana-Maria", "Mărioara", "Marius"], on(2027, 8, 15)), ["Ana-Maria", "Mărioara"]);
  });
  test("whole words only: a surname that merely starts like the name is not one", () => {
    assert.deepEqual(n.celebrants(["Radu Andreescu", "Andreiana", "Sandrei"], andrei), []);
  });
  test("nobody twice, nobody from nothing", () => {
    assert.deepEqual(n.celebrants(["Andrei", "andrei", " Andrei "], andrei), ["Andrei"]);
    assert.deepEqual(n.celebrants([], andrei), []);
    assert.deepEqual(n.celebrants(["", null, undefined], andrei), []);
  });
});

describe("the routine", () => {
  const NOW = new Date("2026-11-30T09:00:00Z");
  const group = (over = {}) => ({ chatId: "g1@g.us", name: "Schi 2027", language: "Romanian", local: { year: 2026, month: 11, day: 30, hour: 11 }, quiet: false, noFilter: false, rules: [], ...over });
  function setup(over = {}) {
    const x = { groups: [group()], members: ["Andrei Pop", "Dan", "Ioana"], sent: [], claims: new Set(), released: 0, wrote: 0, note: "Andrei, la mulți ani. Azi ai voie să întârzii.", sends: true, stranger: null, ...over };
    const deps = {
      groups: async () => x.groups,
      members: async () => x.members,
      recent: async () => [{ from: "Dan", text: "Andrei iar a întârziat" }],
      claim: async (chatId, day) => { const k = `${chatId}|${day}`; if (x.claims.has(k)) return false; x.claims.add(k); return true; },
      release: async (chatId) => { x.released++; for (const k of [...x.claims]) if (k.startsWith(chatId)) x.claims.delete(k); },
      write: async (w) => { x.wrote++; x.asked = w; if (x.note instanceof Error) throw x.note; return x.note; },
      stranger: () => x.stranger,
      send: async (chatId, text) => { x.sent.push([chatId, text]); return x.sends; },
      log: () => {},
    };
    return { x, run: (opts) => n.runNameDays(deps, NOW, opts) };
  }

  test("a group with someone celebrating gets one note, naming them — and only one that day", async () => {
    const { x, run } = setup();
    const [r] = await run();
    assert.equal(r.outcome, "sent");
    assert.deepEqual(r.celebrants, ["Andrei Pop"]);
    assert.deepEqual(x.sent, [["g1@g.us", "Andrei, la mulți ani. Azi ai voie să întârzii."]]);
    assert.equal(x.asked.day.saint, "Sfântul Andrei");
    assert.deepEqual(x.asked.celebrants, ["Andrei Pop"]);
    const [again] = await run();
    assert.equal(again.outcome, "already wished today");
    assert.equal(x.sent.length, 1);
    assert.equal(x.wrote, 1, "nothing is even written the second time");
  });

  test("no name day, or nobody celebrating: nothing happens and nothing is written", async () => {
    const plain = setup({ groups: [group({ local: { year: 2026, month: 11, day: 29, hour: 11 } })] });
    assert.deepEqual(await plain.run(), []);
    const nobody = setup({ members: ["Dan", "Ioana", "Radu Andreescu"] });
    assert.deepEqual(await nobody.run(), []);
    assert.equal(plain.x.wrote + nobody.x.wrote, 0);
  });

  test("not in a group that speaks something else, not where he was told to keep quiet, not at night", async () => {
    for (const [over, why] of [
      [{ language: "English" }, /not a Romanian-speaking group \(English\)/],
      [{ quiet: true }, /asked him to keep quiet/],
      [{ local: { year: 2026, month: 11, day: 30, hour: 7 } }, /not now \(7h there\)/],
      [{ local: { year: 2026, month: 11, day: 30, hour: 20 } }, /not now \(20h there\)/],
    ]) {
      const { x, run } = setup({ groups: [group(over)] });
      const [r] = await run();
      assert.match(r.outcome, why);
      assert.deepEqual(x.sent, []);
      assert.equal(x.claims.size, 0, "the day's turn isn't used up: a later hour can still do it");
    }
  });

  test("the group's own clock decides the day: still the 29th there, no note", async () => {
    const { run } = setup({ groups: [group({ local: { year: 2026, month: 11, day: 29, hour: 23 } })] });
    assert.deepEqual(await run(), []);
  });

  test("a considered no (the room, or its rules) is final for the day", async () => {
    const { x, run } = setup({ note: "no answer" });
    const [r] = await run();
    assert.match(r.outcome, /nothing written/);
    assert.deepEqual(x.sent, []);
    assert.equal(x.released, 0);
    assert.equal((await run())[0].outcome, "already wished today");
  });

  test("a note that names someone who isn't in the group is not sent, and the turn is given back", async () => {
    const { x, run } = setup({ stranger: "Mihai" });
    const [r] = await run();
    assert.match(r.outcome, /named "Mihai", who isn't in the group/);
    assert.deepEqual(x.sent, []);
    assert.equal(x.released, 1);
  });

  test("a failure writing or sending gives the turn back, so the next run tries again", async () => {
    const broke = setup({ note: new Error("model down") });
    assert.match((await broke.run())[0].outcome, /failed: model down/);
    assert.equal(broke.x.released, 1);
    broke.x.note = "Andrei, la mulți ani.";
    assert.equal((await broke.run())[0].outcome, "sent");
    const unsent = setup({ sends: false });
    assert.equal((await unsent.run())[0].outcome, "could not be sent");
    assert.equal(unsent.x.released, 1);
  });

  test("a dry run writes the notes, sends none and uses up nobody's turn", async () => {
    const { x, run } = setup();
    const [r] = await run({ dryRun: true });
    assert.equal(r.outcome, "dry run");
    assert.equal(r.text, "Andrei, la mulți ani. Azi ai voie să întârzii.");
    assert.deepEqual(x.sent, []);
    assert.equal(x.claims.size, 0);
    assert.equal((await run())[0].outcome, "sent");
  });

  test("each group is its own: one failing doesn't stop the next", async () => {
    const { x, run } = setup({ groups: [group({ chatId: "a@g.us", name: "A", quiet: true }), group({ chatId: "b@g.us", name: "B" })] });
    const out = await run();
    assert.deepEqual(out.map(r => [r.group, r.outcome]), [["A", "the group asked him to keep quiet"], ["B", "sent"]]);
    assert.deepEqual(x.sent.map(s => s[0]), ["b@g.us"]);
  });
});

test("what the note is told", () => {
  const p = fs.readFileSync(new URL("../prompts/name-day.txt", import.meta.url), "utf8");
  assert.match(p, /A name day is not a birthday: nothing about age/);
  assert.match(p, /Name nobody else/);
  assert.match(p, /If several of them share a first name, address them together/);
  assert.match(p, /Don't write the saint's name on its own/);
  assert.match(p, /Only what was said in this group is material/);
  assert.match(p, /The group's rules below come first/);
  assert.match(p, /reply strictly with: no answer/);
  assert.match(p, /Only if a \[No filter\] block appears below may you roast them properly/);
});
