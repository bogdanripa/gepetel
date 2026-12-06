// GEP-138: a place lookup asked something specific answers it on its first line,
// and anything unparseable fails closed to "not found".
import { test } from "node:test";
import assert from "node:assert/strict";
import { withAnswerLine, cleanQuestion, PLACE_ANSWER_RULE } from "../dist/placeAnswer.js";

const BLOCK = "Pizzeria Exemplu\nAddress: Str. Fictivă 1\nPhone: 0700 000 000";

test("no question: the text is returned unchanged", () => {
    assert.equal(withAnswerLine("", BLOCK), BLOCK);
    assert.equal(withAnswerLine("   ", "**Answer:** maybe"), "**Answer:** maybe");
    assert.equal(withAnswerLine(undefined, BLOCK), BLOCK);
});

test("yes / no / not found lines are kept and normalised", () => {
    assert.equal(withAnswerLine("takeaway pizza?", `Answer: yes — menu on their site\n${BLOCK}`), `Answer: yes — menu on their site\n${BLOCK}`);
    assert.equal(withAnswerLine("takeaway pizza?", `Answer: NO - dine-in only per their site\n${BLOCK}`), `Answer: no — dine-in only per their site\n${BLOCK}`);
    assert.equal(withAnswerLine("takeaway pizza?", `answer: Not Found — nothing found\n${BLOCK}`), `Answer: not found — nothing found\n${BLOCK}`);
});

test("markdown around the verdict is stripped", () => {
    assert.equal(withAnswerLine("pizza?", `**Answer:** Yes - listed on their menu\n${BLOCK}`), `Answer: yes — listed on their menu\n${BLOCK}`);
    assert.equal(withAnswerLine("pizza?", `\n  **Answer**: no, closed Sundays\n${BLOCK}`), `Answer: no — closed Sundays\n${BLOCK}`);
});

test("a missing or unrecognised verdict fails closed to not found", () => {
    for (const text of [BLOCK, "Answer: probably yes\n" + BLOCK, "Yes, they do pizza.\n" + BLOCK, "Answer: yesterday they were open"]) {
        const out = withAnswerLine("pizza?", text);
        assert.match(out, /^Answer: not found — /);
        assert.ok(out.endsWith(text), "the lookup's text is kept below the line");
    }
});

test("empty text with a question still starts with an Answer line", () => {
    assert.match(withAnswerLine("pizza?", ""), /^Answer: not found/);
    assert.match(withAnswerLine("pizza?", "Couldn't find info on that place."), /^Answer: not found — .*\nCouldn't find info on that place\.$/);
});

test("the question is trimmed and capped", () => {
    assert.equal(cleanQuestion("  do they\n do  takeaway?  "), "do they do takeaway?");
    assert.equal(cleanQuestion("x".repeat(500)).length, 200);
    assert.equal(cleanQuestion(42), "");
});

test("the rule tells the model to claim an offering only on yes", () => {
    assert.match(PLACE_ANSWER_RULE, /ONLY on yes/);
    assert.match(PLACE_ANSWER_RULE, /`question`/);
});
