# Workflow

- Always work directly on `main`: commit and push changes straight to `main`. Do not create feature branches or pull requests unless explicitly asked.

# Tests

- While developing, run only the tests that cover what changed: `node scripts/test-changed.mjs` (uncommitted changes, or the last commit), `--since <ref>` for a range, `--dry` to see the plan. The map from paths to suites is in the script.
- Only for a major release (a version ending in .0, or a release to the Chrome Web Store), run the full suite: `node scripts/test-changed.mjs --all`. Patch releases ship on the tests that cover what changed; CI runs the whole agent suite only on x.y.0 tags.
- The Mongo suites (`tests/mongo.test.mjs`, `tests/*Db.test.mjs`) run under `npm run test:db`: a throwaway mongod (`scripts/with-mongo.mjs`), no setup. `test-changed.mjs` runs them when `src/mongo.ts` or another module they import changes, and CI runs them on every push to `main` (the `tests` job in `deploy.yml`, beside the deploy, not gating it). Every suite gets its URL from `testDbUrl()` (`tests/helpers/testDb.mjs`), which fails the file on a `TEST_DATABASE_URL` that is not a throwaway (loopback, or a database named `*_test`, and never the app's own). A new `*Db` suite goes into `DB_SUITES` in `with-mongo.mjs`: the list is explicit, not a glob.
- Before changing a prompt or a model, replay the real moments against the live model: `node dist/replay.js` (needs `OPENAI_API_KEY`; on the Pi, `docker exec <container> node dist/replay.js`). `--model <id>` compares another model, `--only <text>` narrows, `--runs 3` repeats. When something goes wrong in a chat, the fix comes with a case in `replays/` — names and numbers changed; the repository is public.
