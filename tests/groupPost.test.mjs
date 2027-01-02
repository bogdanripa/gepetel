// Posting from a private chat into groups: what is settled in code (src/groupPost.ts).
import test from "node:test";
import assert from "node:assert/strict";
import gp from "../dist/groupPost.js";

const TEXT = "La cabană avem nevoie de datele astea.\n\nCazare - Casa Molidului\nSosire 5 martie\nPlecare 9 martie";

test("a text they wrote for the group is theirs to post, also from an earlier message", () => {
  assert.ok(gp.theirOwnWords([TEXT], [TEXT, "Acesta este textul", "E la fel"]));
  assert.ok(gp.theirOwnWords([TEXT.replace(/\n+/g, " ").replace(" - ", " – ")], [`Pune pe ambele grupuri la 11: ${TEXT}`]));
  assert.ok(gp.theirOwnWords(["Ce zi vă convine pentru cină?", "joi", "vineri"], ["Fă un poll: Ce zi vă convine pentru cină? joi sau vineri"]));
});

test("anything he added, pieced together or remembers still goes to the check", () => {
  assert.ok(!gp.theirOwnWords([`${TEXT}\nDan vine cu fiica lui`], [TEXT]));
  assert.ok(!gp.theirOwnWords(["sunt la spital până joi și apoi plec la cabană cu toți"], ["sunt la spital până joi", "și apoi plec la cabană cu toți"]));
  assert.ok(!gp.theirOwnWords(["Am diabet"], ["Am diabet"]), "a short remark is not a text for the group");
  assert.ok(!gp.theirOwnWords([TEXT], [TEXT, ...Array(gp.OWN_WORDS_LINES).fill("altceva")]), "said long ago");
  assert.ok(!gp.theirOwnWords([], [TEXT]));
  assert.ok(!gp.theirOwnWords(["", "  "], [TEXT]));
});

test("his own words quoted in their reply are not theirs", () => {
  const his = "știu că ești alergic la nuci și că pleci în martie la munte";
  for (const mark of ["", "[forwarded] "]) {
    assert.ok(!gp.theirOwnWords([his], [`${mark}[replying to Gepetel: "${his}"] pune asta pe grup`]));
    assert.ok(gp.theirOwnWords([TEXT], [`${mark}[replying to Gepetel: "Ce text?"] ${TEXT}`]));
  }
});

test("what passed for one group passes for the next, for that person only", () => {
  const t = Date.now();
  gp.notePassed("a", TEXT, t);
  assert.ok(gp.hasPassed("a", TEXT, t + 60_000));
  assert.ok(!gp.hasPassed("b", TEXT, t));
  assert.ok(!gp.hasPassed("a", TEXT + " și încă ceva", t));
  assert.ok(!gp.hasPassed("a", TEXT, t + 13 * 3600_000));
});

test("a text wanted at 11:00 is known to be for later, until 11:00", () => {
  const at = iso => Date.parse(iso);
  gp.noteWantedAt("a", { kind: "text", text: TEXT, run_on_date: "2027-03-05", hour_local: 11 }, "Europe/Bucharest", at("2027-03-05T08:33:00Z"));
  assert.match(gp.wantedLater("a", TEXT, at("2027-03-05T08:36:00Z")), /2027-03-05 at 11:00 \(Europe\/Bucharest\)/);
  assert.equal(gp.wantedLater("a", TEXT, at("2027-03-05T09:00:00Z")), "");
  assert.equal(gp.wantedLater("b", TEXT, at("2027-03-05T08:36:00Z")), "");
  gp.noteWantedAt("c", { kind: "text", text: TEXT, days_of_week: [1], hour_local: 11 }, "Europe/Bucharest");
  assert.equal(gp.wantedLater("c", TEXT), "");
});

test("times are on their clock", () => {
  assert.equal(gp.localMinute(new Date("2027-01-02T08:36:00Z"), "Europe/Bucharest"), "2027-01-02 10:36");
  assert.equal(gp.localMinute(new Date("2027-01-01T22:30:00Z"), "Europe/Bucharest"), "2027-01-02 00:30");
  assert.equal(gp.localMinute(new Date("2027-01-02T08:36:00Z"), "nowhere"), "2027-01-02 08:36");
});
