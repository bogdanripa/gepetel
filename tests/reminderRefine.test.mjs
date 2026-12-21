// GEP-290: a group follow-up that repeats or refines a reminder just set
// updates it instead of adding a second. The rule is pure
// (util.sameReminderSubject / refinesReminder / refinedTitle); the database
// half is in remindersDb.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import u from "../dist/util.js";

const same = [
  ["Print E&RTOS SUBJ", "Print Exp_2.doc.pdf for E&RTOS SUBJ"],
  ["Submit the form", "Submit the form (the blue one)"],
  ["Plătește chiria", "Plateste chiria la Ana"],
  ["Call mom", "call mom."],
];
const different = [
  ["Pay rent", "Call grandma"],
  ["Pay rent", "Pay electricity bill"],
  ["Call mom", "Call dad"],
  ["Take medicine", "Take out the trash"],
  ["Bring cake", "Bring drinks"],
  // Two people's reminders, same minute, one turn (GEP-232): never merged.
  ["Ana brings the cake", "Bob brings the cake"],
  ["Pay rent to Ana", "Pay rent to Bob"],
  ["Ana: bring cake", "Bob: bring cake"],
];
for (const [a, b] of same) test(`same subject: "${a}" ~ "${b}"`, () => {
  assert.equal(u.sameReminderSubject(a, b), true);
  assert.equal(u.sameReminderSubject(b, a), true);
});
for (const [a, b] of different) test(`different subject: "${a}" ≠ "${b}"`, () => {
  assert.equal(u.sameReminderSubject(a, b), false);
  assert.equal(u.sameReminderSubject(b, a), false);
});
test("empty titles never match", () => {
  assert.equal(u.sameReminderSubject("", "Pay rent"), false);
  assert.equal(u.sameReminderSubject("!!", "??"), false);
});

const NOW = new Date("2026-12-20T06:00:00Z");
const DUE = new Date("2026-12-22T06:30:00Z");
const ago = ms => new Date(NOW.getTime() - ms);
const row = (o = {}) => ({ reminder_id: "r1", title: "Print E&RTOS SUBJ", due_date: DUE, created_at: ago(32_000), is_individual: false, phone_number: null, recurrence: null, ...o });
const ask = (o = {}) => ({ title: "Print Exp_2.doc.pdf for E&RTOS SUBJ", due_date: DUE, is_individual: false, ...o });

test("the window is 15 minutes", () => assert.equal(u.REFINE_WINDOW_MS, 15 * 60_000));
test("a refinement 32 s later matches the pending row", () => {
  assert.equal(u.refinesReminder(ask(), [row()], NOW)?.reminder_id, "r1");
});
test("14:59 old is in, 15:01 old is out", () => {
  assert.ok(u.refinesReminder(ask(), [row({ created_at: ago(14 * 60_000 + 59_000) })], NOW));
  assert.equal(u.refinesReminder(ask(), [row({ created_at: ago(15 * 60_000 + 1_000) })], NOW), null);
});
test("same minute matches, seconds apart within it too; a different minute does not", () => {
  assert.ok(u.refinesReminder(ask({ due_date: new Date(DUE.getTime() + 30_000) }), [row()], NOW));
  assert.ok(u.refinesReminder(ask({ due_date: DUE.toISOString() }), [row()], NOW));
  assert.equal(u.refinesReminder(ask({ due_date: new Date(DUE.getTime() + 60_000) }), [row()], NOW), null);
});
test("individual vs group never match", () => {
  assert.equal(u.refinesReminder(ask({ is_individual: true, phone_number: "+40711111111" }), [row()], NOW), null);
  assert.equal(u.refinesReminder(ask(), [row({ is_individual: true, phone_number: "+40711111111" })], NOW), null);
});
test("individual: same phone digits match, two different phones do not", () => {
  const mine = row({ is_individual: true, phone_number: "+40 711 111 111" });
  assert.ok(u.refinesReminder(ask({ is_individual: true, phone_number: "40711111111" }), [mine], NOW));
  assert.equal(u.refinesReminder(ask({ is_individual: true, phone_number: "+40722222222" }), [mine], NOW), null);
});
test("a recurring pending row is never refined", () => {
  assert.equal(u.refinesReminder(ask(), [row({ recurrence: "weekly" })], NOW), null);
});
test("a different subject at the same minute is not a refinement", () => {
  assert.equal(u.refinesReminder(ask({ title: "Call grandma" }), [row({ title: "Pay rent" })], NOW), null);
});
test("of two matches, the newest wins", () => {
  const older = row({ reminder_id: "old", created_at: ago(10 * 60_000) });
  const newer = row({ reminder_id: "new", created_at: ago(60_000) });
  assert.equal(u.refinesReminder(ask(), [newer, older], NOW)?.reminder_id, "new");
  assert.equal(u.refinesReminder(ask(), [older, newer], NOW)?.reminder_id, "new");
});
test("nothing pending, or an unreadable time → null", () => {
  assert.equal(u.refinesReminder(ask(), [], NOW), null);
  assert.equal(u.refinesReminder(ask({ due_date: "not a date" }), [row()], NOW), null);
});

test("refinedTitle keeps the new title when it says more", () => {
  assert.equal(u.refinedTitle("Print E&RTOS SUBJ", "Print Exp_2.doc.pdf for E&RTOS SUBJ"), "Print Exp_2.doc.pdf for E&RTOS SUBJ");
  assert.equal(u.refinedTitle("Submit the form", "Submit the form (the blue one)"), "Submit the form (the blue one)");
});
test("refinedTitle keeps the old title when the repeat says less", () => {
  assert.equal(u.refinedTitle("Print Exp_2.pdf for E&RTOS", "Print E&RTOS"), "Print Exp_2.pdf for E&RTOS");
});
test("refinedTitle: a reworded title of the same size is the new one; an empty one keeps the old", () => {
  assert.equal(u.refinedTitle("Plătește chiria", "Plateste chiria la Ana"), "Plateste chiria la Ana");
  assert.equal(u.refinedTitle("Pay rent", "  "), "Pay rent");
});
