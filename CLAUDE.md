# Workflow

- Always work directly on `main`: commit and push changes straight to `main`. Do not create feature branches or pull requests unless explicitly asked.

# Tests

- While developing, run only the tests that cover what changed: `node scripts/test-changed.mjs` (uncommitted changes, or the last commit), `--since <ref>` for a range, `--dry` to see the plan. The map from paths to suites is in the script.
- Only for a major release (a version ending in .0, or a release to the Chrome Web Store), run the full suite: `node scripts/test-changed.mjs --all`. Patch releases ship on the tests that cover what changed; CI runs the whole agent suite only on x.y.0 tags.
- The Mongo suites (`tests/mongo.test.mjs`, `tests/*Db.test.mjs`) run under `npm run test:db`: a throwaway mongod (`scripts/with-mongo.mjs`), no setup. `test-changed.mjs` runs them when `src/mongo.ts` or another module they import changes, and CI runs them on every push to `main` (the `tests` job in `deploy.yml`, beside the deploy, not gating it). Every suite gets its URL from `testDbUrl()` (`tests/helpers/testDb.mjs`), which fails the file on a `TEST_DATABASE_URL` that is not a throwaway (loopback, or a database named `*_test`, and never the app's own). A new `*Db` suite goes into `DB_SUITES` in `with-mongo.mjs`: the list is explicit, not a glob.
- Before changing a prompt or a model, replay the real moments against the live model: `node dist/replay.js` (needs `OPENAI_API_KEY`; on the Pi, `docker exec <container> node dist/replay.js`). `--model <id>` compares another model, `--only <text>` narrows, `--runs 3` repeats.
- Replays spend the same prepaid OpenAI balance real chats and calls run on. On 2026-12-06 parallel tasks replaying the whole file ×3 (before and after, more than once) spent $70 in an afternoon, ran it to zero, and every real reply and call went silent. So:
  - Replay only the cases your change touches: `--only <text>`, `--runs 3`. `--runs 10` is for a handful of cases you are actually fixing, not a baseline of everything.
  - The whole file runs once (`node dist/replay.js`, no `--runs`), and only for a change that can affect every reply (a model swap, the shared part of a prompt).
  - `replay.js` refuses the whole file with `--runs > 1`, or more than 100 runs in all, unless `--i-know-it-costs` is passed. Where it has the database (the production container), it also holds a lock so only one replay runs at a time, and counts every run against a 600-run budget shared by all replays over 24 hours (`replaybudget` collection) — thirty agents each staying under 100 still stop at one ceiling. Don't pass it on your own — a plan that needs it is a question for the owner, with the run count.
  - Never run two replays at once; one that hits `429` is not a result, and re-running it doubles the bill. When something goes wrong in a chat, the fix comes with a case in `replays/` — names and numbers changed; the repository is public.

# Costs

- Every OpenAI call is a row in `llmcalls` (`src/llmUsage.ts`): replies, pictures, voice notes, phone calls, replays, and the ones that failed. Each has what it was for (`module:function`, read off the stack), whose chat, the token counts as the API returned them, and the dollars those come to on the price list in that file. `/usage` (the admin password) shows it by day, model, purpose and chat; `/usage.json` is the same data.
- A new OpenAI client goes through `usage.meter()`. Anything billed that is not a Responses, Images or Transcriptions call is recorded by hand (`recordRealtime`, `recordTranscription`, `recordMinutes`).
- Prices change (the group model went from $4/$20 to $5/$30 without anyone noticing). `PRICES` carries the day it was read (`PRICED_ON`); re-read OpenAI's pricing page when adding or swapping a model. A model with no price shows as "unpriced" on the page, never as a quiet $0.
