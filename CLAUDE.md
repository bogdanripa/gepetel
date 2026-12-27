# Workflow

- Always work directly on `main`: commit and push changes straight to `main`. Do not create feature branches or pull requests unless explicitly asked.

# Tests

- While developing, run only the tests that cover what changed: `node scripts/test-changed.mjs` (uncommitted changes, or the last commit), `--since <ref>` for a range, `--dry` to see the plan. The map from paths to suites is in the script.
- Only for a major release (a version ending in .0, or a release to the Chrome Web Store), run the full suite: `node scripts/test-changed.mjs --all`. Patch releases ship on the tests that cover what changed; CI runs the whole agent suite only on x.y.0 tags.
- The Mongo suites (`tests/mongo.test.mjs`, `tests/*Db.test.mjs`) run under `npm run test:db`: a throwaway mongod (`scripts/with-mongo.mjs`), no setup. `test-changed.mjs` runs them when `src/mongo.ts` or another module they import changes, and CI runs them on every push to `main` (the `tests` job in `deploy.yml`, beside the deploy, not gating it). Every suite gets its URL from `testDbUrl()` (`tests/helpers/testDb.mjs`), which fails the file on a `TEST_DATABASE_URL` that is not a throwaway (loopback, or a database named `*_test`, and never the app's own). A new `*Db` suite goes into `DB_SUITES` in `with-mongo.mjs`: the list is explicit, not a glob.
- Before changing a prompt or a model, replay the real moments against the live model: `node dist/replay.js` (needs `OPENAI_API_KEY`; on the Pi, `docker exec <container> node dist/replay.js`). `--model <id>` compares another model, `--only <text>` narrows, `--runs 3` repeats.
- Replays spend real money, out of the $2 a day all agents share (*Costs* below). So:
  - Replay only the cases your change touches: `--only <text>`, `--runs 3`. `--runs 10` is for a handful of cases you are actually fixing, not a baseline of everything.
  - A replay prints its estimate first: about $0.18 a run for a group case, $0.01 for a 1:1 or a yes/no check. The whole file is estimated at about $15, so it always needs the owner's written yes. Ask for it only for a change that can affect every reply (a model swap, the shared part of a prompt), and run it once.
  - `replay.js` refuses the whole file with `--runs > 1`, more than 100 runs in all, or an estimate that would pass the $2.
  - When something goes wrong in a chat, the fix comes with a case in `replays/` — names and numbers changed; the repository is public.

# Costs

Real chats and calls run on one prepaid OpenAI balance, and agents' tests use the same key. Replays emptied it on 2026-12-06 ($70 in an afternoon) and one-off model trials on 2026-12-27; each time every real reply went silent. The rules:

1. Spend nothing on OpenAI unless your task says so and names a dollar limit. No limit named means $0.
2. All agents together spend at most **$2 in any 24 hours**, replays and one-off scripts included. More needs Bogdan's written yes, with the amount.
3. Try the free way first: unit tests, recorded results, documentation. Make each paid call once; don't repeat one because it failed.
4. On a 429, or "no credits remaining", stop and report. Don't retry.
5. One-off scripts go through the same guard as replays (below), so they are counted and appear on `/usage`.
6. Your report says how many calls were made and what they cost. The guard prints both when the run ends.

The guard is `guarded()` in `src/agentBudget.ts`. It adds up the last 24 hours of agents' rows in `llmcalls`, refuses a plan that would pass $2, and checks again before every call; the up to 4 calls already in the air still finish. One agent run at a time. It refuses what it can't count: a model with no price, or the production key with no database. `--i-know-it-costs` lifts the amounts (the $2, the replay's run limits) and nothing else, and only with Bogdan's written yes.

`npm run test:llm` runs inside it too: about $1.98 for the file, so nearly the whole day's budget.

If `OPENAI_TEST_API_KEY` is set, replays, scripts and `test:llm` use it and never the production key; real chats and calls never use it.

**A one-off script** states its planned cost and its models, and makes its calls inside `guarded()`:

```js
// trial.mjs — run on the Pi: docker exec -i <container> node --input-type=module - < trial.mjs
import { guarded } from "./dist/agentBudget.js";
await guarded({ name: "GEP-123 trial", plannedUsd: 0.30, models: ["gpt-5.6-luna"] }, async ({ client, check }) => {
    const r = await client.responses.create({ model: "gpt-5.6-luna", input: "…" });
    console.log(r.output_text);
});
process.exit(0);
```

`client` counts `responses.create` (a streamed one: `usage.record` when it ends), images and transcriptions; functions imported from `dist/oai.js` are counted too. A Realtime or Live session is not: `await check(model)` before opening it, and record it by hand as soon as it ends (`usage.recordRealtime`, `usage.recordMinutes`), inside `guarded()`. Never build an OpenAI client or call `api.openai.com` outside it.

- Every OpenAI call is a row in `llmcalls` (`src/llmUsage.ts`): replies, pictures, voice notes, phone calls, replays, and the ones that failed. Each has what it was for (`module:function`, read off the stack), whose chat, the token counts as the API returned them, and the dollars those come to on the price list in that file. `/usage` (the admin password) shows it by day, model, purpose and chat; `/usage.json` is the same data.
- A new OpenAI client goes through `usage.meter()`. Anything billed that is not a Responses, Images or Transcriptions call is recorded by hand (`recordRealtime`, `recordTranscription`, `recordMinutes`).
- What every reply carries has a size budget (`BASE_MAX_CHARS`, `TOOLS_MAX_CHARS` in `groupHowTo.ts` for groups, `dmHowTo.ts` for private chats), checked by the tests. Don't raise it to fit a new rule: put the rule in the topic it belongs to, in `prompts/group-how/` or `prompts/dm-how/`.
- Prices change (the group model went from $4/$20 to $5/$30 without anyone noticing). `PRICES` carries the day it was read (`PRICED_ON`); re-read OpenAI's pricing page when adding or swapping a model. A model with no price shows as "unpriced" on the page, never as a quiet $0.
