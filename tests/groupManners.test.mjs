// How Gepetel behaves as the new member of somebody else's group.
//
// Every case here is from one family group (2026-11-18/19) that told him, a day
// after he was added, "there's no need for you here". Nothing he did wrong
// there was exotic: he talked too much, signed every line with the same emoji,
// kept using a character he had been asked three times to stop using, answered
// lines that were not for him, and did not know two facts about himself that
// the code knew exactly. These are the parts that are no longer left to a
// prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
const u = (await import("../dist/util.js")).default;

test("long dashes never leave, however the model wrote them", () => {
  assert.equal(u.plainDashes("תודה על האדד, חברים — נראה שכאן"), "תודה על האדד, חברים - נראה שכאן");
  assert.equal(u.plainDashes("You’re right—I didn’t"), "You’re right - I didn’t");
  assert.equal(u.plainDashes("cina 300 lei — Bogdan a plătit"), "cina 300 lei - Bogdan a plătit");
  assert.equal(u.plainDashes("12:00–12:30, 4–6 sept"), "12:00-12:30, 4-6 sept");
  assert.equal(u.plainDashes("— Bună"), "- Bună", "a line that opens with one");
  assert.equal(u.cleanWhatsAppText("gata — am pus"), "gata - am pus", "and the send path uses it");
});

test("what is not a long dash is left alone", () => {
  assert.equal(u.plainDashes("ב־48 השעות, well-known, 2026-11-18"), "ב־48 השעות, well-known, 2026-11-18");
  assert.equal(u.plainDashes("```a — b```"), "```a — b```", "a code block is somebody's text, not his prose");
});

test("the emoji from his last line does not go out again", () => {
  assert.equal(u.dropRepeatedEmoji("תבקש מדן את הכפתור 😌", "אפס 😌"), "תבקש מדן את הכפתור");
  // The reply that agreed to stop, signed with the thing it agreed to stop.
  assert.equal(u.dropRepeatedEmoji("צודק. בלי מקפים ארוכים, ועם פחות 😌. נרשם.", "מגוון 😌"), "צודק. בלי מקפים ארוכים, ועם פחות. נרשם.");
  assert.equal(u.dropRepeatedEmoji("gata 😄 și 🍫", "ok 👍"), "gata 😄 și 🍫", "a different one is fine");
  assert.equal(u.dropRepeatedEmoji("ok ❤️", "da ❤"), "ok", "with or without the variation selector");
});

test("a lone emoji is an answer, not decoration, and stays", () => {
  assert.equal(u.dropRepeatedEmoji("👍", "ok 👍"), "👍");
  assert.equal(u.dropRepeatedEmoji("salut", ""), "salut");
});

test("a quote of his line that tags somebody else is said to them", () => {
  assert.equal(u.addressedToSomeoneElse("@דן לוי"), true);
  assert.equal(u.addressedToSomeoneElse("@Dan what is this"), true);
  assert.equal(u.addressedToSomeoneElse("@gepetel תרגיע אותה"), false);
  assert.equal(u.addressedToSomeoneElse("@Dan ask @gepetel"), false, "his name anywhere in it is still a summons");
  assert.equal(u.addressedToSomeoneElse("write to a@b.c"), false, "an address is not a tag");
  assert.equal(u.addressedToSomeoneElse("how much did Dan pay?"), false);
});

test("a laugh closes an exchange; it does not ask for another line", () => {
  for (const s of ["אההה.. חחח", "🤣🤣🤣🤣", "haha", "hahaha lol", "חחחח", "jajaja", ":))", "=)))"]) assert.equal(u.onlyALaugh(s), true, s);
  // Short is not the same as empty: these are words, and may be an answer.
  for (const s of ["רקקק??😂", "טוב", "כן", "ok", "what?", "מה?", "7 הודעות", "da", ""]) assert.equal(u.onlyALaugh(s), false, s);
});

test("five lines of his in ten minutes, and only his name wakes him", () => {
  assert.equal(u.overTalking(4), false);
  assert.equal(u.overTalking(5), true);
  assert.equal(u.BURST_WINDOW_MS, 10 * 60 * 1000);
});

// One member asking him things, one after another, is a conversation, not him
// over-talking a group (Hydrabrew, 2026-12-12: four questions, four answers,
// then "reply!" logged as talked-enough). Names changed.
{
  const now = new Date("2026-12-12T10:10:00Z");
  const since = new Date(now.getTime() - u.BURST_WINDOW_MS);
  const at = min => new Date(now.getTime() - min * 60_000);
  const exchange = (asker = "Ravi") => [
    { from: "Meera", text: "morning all", at: at(30) },
    { from: asker, text: "which grinder for the cold brew?", at: at(9) },
    { from: "Gepetel", text: "A burr grinder on its coarsest setting.", at: at(8.8) },
    { from: asker, text: "how long to steep?", at: at(8.5) },
    { from: "Gepetel", text: "16 to 18 hours in the fridge.", at: at(8.3) },
    { from: asker, text: "ratio?", at: at(8) },
    { from: "Gepetel", text: "1 part coffee to 8 parts water.", at: at(7.8) },
    { from: "Gepetel", text: "[reacted 👍 to Ravi]", at: at(7.7) },
    { from: asker, text: "and to dilute after?", at: at(7.5) },
    { from: "Gepetel", text: "Half and half with water or milk.", at: at(7.3) },
    { from: "Gepetel", text: "Taste it before diluting the whole batch.", at: at(7.2) },
  ];
  test("(a) one asker, many questions: the brake spares the prod", () => {
    const recent = [...exchange(), { from: "Ravi", text: "reply!", at: at(0) }];
    assert.equal(recent.filter(m => m.from === "Gepetel" && !m.text.startsWith("[reacted ")).length >= u.BURST_REPLIES, true);
    assert.equal(u.oneOnOne(recent, "Ravi", since), true);
  });
  test("(b) a group talking among itself, him chiming in: still braked", () => {
    const recent = [
      { from: "Meera", text: "dinner at 8?", at: at(9) },
      { from: "Gepetel", text: "8 works for the restaurant, they close at 11.", at: at(8.9) },
      { from: "Arjun", text: "I can do 8:30", at: at(8) },
      { from: "Gepetel", text: "Booking for 8:30 is still open.", at: at(7.9) },
      { from: "Ravi", text: "who's driving", at: at(7) },
      { from: "Gepetel", text: "It's 20 minutes by car.", at: at(6.9) },
      { from: "Meera", text: "I'll drive", at: at(6) },
      { from: "Gepetel", text: "Parking is free after 7.", at: at(5.9) },
      { from: "Arjun", text: "nice", at: at(5) },
      { from: "Gepetel", text: "Enjoy!", at: at(4.9) },
      { from: "Ravi", text: "see you all there", at: at(0) },
    ];
    for (const who of ["Ravi", "Meera", "Arjun"]) {
      const r = who === "Ravi" ? recent : [...recent, { from: who, text: "ok", at: now }];
      assert.equal(u.oneOnOne(r, who, since), false, who);
    }
  });
  test("(c) someone else writes in between: braked", () => {
    const recent = exchange();
    recent.splice(6, 0, { from: "Meera", text: "same question here", at: at(8.1) });
    assert.equal(u.oneOnOne([...recent, { from: "Ravi", text: "reply!", at: at(0) }], "Ravi", since), false);
  });
  test("(d) his first counted line answered somebody else: braked", () => {
    const recent = [
      { from: "Meera", text: "is the shop open today?", at: at(9.5) },
      { from: "Gepetel", text: "Until 18:00 today.", at: at(9) },
      ...exchange().slice(3),
      { from: "Ravi", text: "reply!", at: at(0) },
    ];
    assert.equal(u.oneOnOne(recent, "Ravi", since), false);
  });
  test("(e) the prod comes from someone else: braked", () => {
    const recent = [...exchange(), { from: "Meera", text: "reply!", at: at(0) }];
    assert.equal(u.oneOnOne(recent, "Meera", since), false);
    assert.equal(u.oneOnOne(recent, "Ravi", since), false, "and it is not Ravi's message being decided");
  });
  test("only lines inside the window count, and none at all keeps the brake", () => {
    // His lines before the window are not the burst: the exchange inside it
    // starts at its first counted line, and an empty window is not an exception.
    assert.equal(u.oneOnOne([{ from: "Gepetel", text: "old", at: at(30) }, { from: "Ravi", text: "hi", at: now }], "Ravi", since), false);
    assert.equal(u.oneOnOne([], "Ravi", since), false);
    assert.equal(u.oneOnOne(exchange(), "", since), false);
  });
}

test("he is told what he can have seen, and since when", () => {
  const now = new Date("2026-11-19T12:35:00Z");
  const s = u.groupStanding({ addedAt: new Date("2026-11-18T12:52:00Z"), dailyReplyCount: 0, dailyReplyLimit: 20, dailyResetDate: "2026-11-19" }, now);
  assert.match(s, /joined this group 24 hours ago \(2026-11-18\)/);
  assert.match(s, /ONLY what was written here since then/);
  assert.match(s, /never answer about "the last month"/);
});

test("he is told how many replies he has left, because he does have a counter", () => {
  const now = new Date("2026-11-18T14:03:00Z");
  const s = u.groupStanding({ addedAt: new Date("2026-11-18T12:52:00Z"), dailyReplyCount: 17, dailyReplyLimit: 20, dailyResetDate: "2026-11-18" }, now);
  assert.match(s, /Replies you still have LEFT today in this group: 3 \(your daily limit is 20/);
  assert.match(s, /the answer is 3 — what remains, not what you have used/);
  // "3 of 20" was read as 3 used and answered as 17 (GEP-184): no used count to repeat.
  assert.doesNotMatch(s, /\b17\b|3 of 20/);
  assert.match(s, /real counter/);
  assert.match(s, /nearly out/);
  // Yesterday's count is not today's.
  assert.match(u.groupStanding({ dailyReplyCount: 20, dailyReplyLimit: 20, dailyResetDate: "2026-11-17" }, now), /LEFT today in this group: 20 \(your daily limit is 20/);
  assert.doesNotMatch(u.groupStanding({ dailyReplyCount: 2, dailyReplyLimit: 20, dailyResetDate: "2026-11-18" }, now), /nearly out/);
});

test("he is the new one for three days", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  assert.equal(u.isNewcomer(new Date("2026-11-18T12:52:00Z"), now), true);
  assert.equal(u.isNewcomer(new Date("2026-11-10T12:52:00Z"), now), false);
  assert.equal(u.isNewcomer(null, now), false, "a group from before this was recorded is not new");
});

// The prompts that carry the rest. These are not style checks: each asserted
// phrase is the instruction whose absence produced a specific line in that group.
const prompts = (await import("../dist/prompts.js")).default;
test("the group prompt lets him say nothing, which it never used to mention", () => {
  const p = prompts.loadPrompt("group-reply", { groupname: "x", numberofparticipants: "3", pollvotes: "" });
  assert.match(p, /`no answer`/);
  assert.match(p, /tagging ANOTHER member/);
  assert.match(p, /set_house_rule/);
  assert.match(p, /NEVER tell the group what they should or shouldn't share/);
  assert.match(prompts.loadPrompt("group-how/about_me"), /privacy\.html/);
});

test("the greeting says what he is, and leaves a group's own dark joke alone", () => {
  const p = prompts.loadPrompt("group-greeting", { groupname: "x", language: "Hebrew", history: "" });
  assert.match(p, /an AI assistant/);
  assert.match(p, /war, alarms, illness/);
  assert.match(p, /No emoji/);
});

test("the voice does not decide the language", () => {
  assert.match(prompts.loadPrompt("voice"), /NOTHING about which language to write in/);
  assert.match(prompts.loadPrompt("daily-limit", { language: "Hebrew" }), /language of the group's last lines/);
});

// GEP-144: asked to phone and book, he improvised "nothing is connected here, my
// boss sold the feature". The errand lives in a 1:1, so the group is told where.
const outbound = (await import("../dist/voiceOutbound.js")).default;
test("a group asked to phone a business is pointed to the private chat, or told plainly calls are off", () => {
  const on = outbound.groupCallsLine(true), off = outbound.groupCallsLine(false);
  assert.match(on, /private chat/);
  assert.match(on, /Never say you have no phone, can't call, or that nothing is connected/);
  assert.doesNotMatch(off, /private chat/, "with calls off there is nothing to send them to");
  assert.match(off, /You can't phone places/);
  assert.match(off, /nothing about what is or isn't connected/);
  const g = prompts.loadPrompt("group-reply", { groupname: "x", numberofparticipants: "3", pollvotes: "", businesscalls: on });
  assert.ok(g.includes(on) && !g.includes("{{businesscalls}}"));
  assert.match(g, /Never a joke at the expense of the person who built you or of whoever added you/);
  assert.match(g, /A limitation is said plainly, in one line, about you/);
});

// GEP-270: only the sender's own words call him by name, never the message
// they quote. These run the same two steps handleIncomingMessage and
// processIncomingMessage do: quotesHim on the reply's own text, then addressing.
function decide({ ownText, quotedFrom = null, quotedText = "hello all", isGroup = true }) {
  const repliedToBot = quotedFrom ? u.quotesHim(quotedFrom, ownText, quotedText) : false;
  return { repliedToBot, ...u.addressing({ isGroup, ownText, repliedToBot }) };
}

test("GEP-270: a laugh under his line is not a call and does not wake him", () => {
  assert.deepEqual(decide({ ownText: "😂😂", quotedFrom: "Gepetel" }), { repliedToBot: false, byName: false, mentioned: false });
  // what the old code read: the folded quote carries his name
  assert.equal(u.isMentioned(u.formatQuotedContext({ from: "Gepetel", text: "hello all" }, "😂😂")), true);
});

test("GEP-270: an answer to a message that tagged him is not a call", () => {
  const quoted = { from: "Ira", text: "@Ira @RawBot @gepetel" };
  const answer = "Sure, here are the three options I found";
  assert.deepEqual(decide({ ownText: answer, quotedFrom: quoted.from }), { repliedToBot: false, byName: false, mentioned: false });
  assert.equal(u.isMentioned(u.formatQuotedContext(quoted, answer)), true, "the folded text alone would have woken him");
  // the same answer with no quote at all — unchanged
  assert.deepEqual(decide({ ownText: answer }), { repliedToBot: false, byName: false, mentioned: false });
});

test("GEP-270: his name in the reply's own words is a call, whoever is quoted", () => {
  for (const from of ["Ira", "Gepetel"]) {
    const d = decide({ ownText: "@gepetel what do you think?", quotedFrom: from });
    assert.equal(d.byName, true, from);
    assert.equal(d.mentioned, true, from);
  }
});

test("GEP-270: a plain question under his line wakes him by the quote, not by name", () => {
  assert.deepEqual(decide({ ownText: "what do you think?", quotedFrom: "Gepetel" }), { repliedToBot: true, byName: false, mentioned: true });
});

test("GEP-270: tagging someone else under his line is neither a call nor a reply to him", () => {
  assert.deepEqual(decide({ ownText: "@Dan look at this", quotedFrom: "Gepetel" }), { repliedToBot: false, byName: false, mentioned: false });
});

test("GEP-270: a 1:1 chat is always addressed to him; a forwarded text's own words still count", () => {
  assert.equal(decide({ ownText: "😂😂", quotedFrom: "Gepetel", isGroup: false }).mentioned, true);
  assert.equal(decide({ ownText: "Gepetel, ce zici de asta?" }).byName, true);
});

// GEP-296: a post he passed on for a member is that member's, not his.
const RELAYED = [
  "Days off, please.\n\n— via @Dan",
  "Days off, please.\n\n— via @dan marin (office), HR",   // as archived: any full name
  "Days off, please. - via @Dan Pop",
  "Days off, please. (via @Dan)",
  "Days off, please.\n\n— via @40700000000",
  "Days off, please.\n\n— via @Member-a1b",
  "[poll] Lunch? (via @Dan) — options: Pizza, Sushi",
];

test("GEP-296: quoting a post he relayed is not a call; his name in the reply still is", () => {
  for (const quotedText of RELAYED) {
    const plain = decide({ ownText: "please enter your days off for December", quotedFrom: "Gepetel", quotedText });
    assert.deepEqual(plain, { repliedToBot: false, byName: false, mentioned: false }, quotedText);
    assert.equal(decide({ ownText: "@gepetel you seem undecided", quotedFrom: "Gepetel", quotedText }).mentioned, true, quotedText);
  }
});

test("GEP-296: quoting a line of his own still wakes him", () => {
  for (const quotedText of ["Done, 3 PM.", "Directions - via Google Maps", "Two rooms left (via Booking)", "Mail it — via @Dan — by Friday", "[poll] Lunch? — options: Pizza, Sushi"]) {
    assert.equal(decide({ ownText: "and tomorrow?", quotedFrom: "Gepetel", quotedText }).mentioned, true, quotedText);
  }
});
