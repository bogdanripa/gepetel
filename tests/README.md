# Tests

Plain-JS tests using Node's built-in runner (`node:test`) — no extra dependencies.
They import the **compiled** code from `dist/`, so the build runs first.

There are three tiers; the integration and behavioral tiers **self-skip** under a
plain `npm test`, so it is always safe to run.

## Tiers

| Tier | File | Needs | Command |
|------|------|-------|---------|
| Unit (pure logic) | `util.test.mjs` | nothing | `npm run test:unit` |
| Integration (MongoDB) | `mongo.test.mjs`, `*Db.test.mjs` | nothing (a throwaway mongod is started) | `npm run test:db` |
| Behavioral (LLM) | `llm.test.mjs` | `RUN_LLM_TESTS=1`, a key, room in the shared $2 | `npm run test:llm` |

`npm test` runs every `*.test.mjs` file; the integration suites skip there (no
`TEST_DATABASE_URL`) and the LLM ones skip without `RUN_LLM_TESTS`.

## Notes

- **Integration**: `npm run test:db` (alias `test:integration`) builds, starts a
  throwaway `mongod` with `scripts/with-mongo.mjs` (`mongodb-memory-server-core`;
  the binary is downloaded on first use and cached, in CI under
  `MONGOMS_DOWNLOAD_DIR`), runs the suites listed in `DB_SUITES` there **one file
  at a time** (they share one database, and `mongo.test.mjs` queries every group
  in it), then stops it, on Ctrl-C too. CI runs it on every push to `main`.
  ```sh
  npm run test:db
  node scripts/with-mongo.mjs node --test tests/goalsDb.test.mjs   # one suite
  ```
  The list is explicit, not a glob: a new `*Db` suite goes into `DB_SUITES` by
  its author. `oauthLinkDb` and `pulseNightDb` are not in it yet (GEP-189).

  **The guard.** Every DB suite takes its URL from `testDbUrl()`
  (`helpers/testDb.mjs`, unit-tested in `testDb.test.mjs`). Unset, the suite
  skips. Set to something that is not a throwaway, the file **fails**: a
  throwaway is a loopback host or a database whose name ends in `_test`, and it
  is never `GEPETEL_DATABASE_URL`/`GEPETEL_DATABASE_URL1` (same hosts and
  database). It sits in the test files, not only in the harness, because
  `TEST_DATABASE_URL=… node --test …` never goes through the harness.

  **Your own database instead** (it wins over the harness, and the guard still
  applies):
  ```sh
  TEST_DATABASE_URL="mongodb+srv://user:pass@cluster0.../gepetel_test" npm run test:db
  ```

  Never hold a `MongoMemoryServer` in a process that then runs the tests with
  `spawnSync`. The blocked event loop stops draining mongod's pipe, mongod
  stalls, and every test is cancelled at the timeout. That is why the harness
  is its own process and uses async `spawn`.
- **Behavioral**: these call the real OpenAI models, so they cost money and are
  non-deterministic. They run inside the $2 a day all agents share (*Costs* in
  `CLAUDE.md`), so the rules there apply: a dollar limit in your task first, and
  no second run because one failed. Assertions are kept robust (yes/no gate
  decisions, presence of `@gepetel`, absence of URLs in gossip).
  ```sh
  RUN_LLM_TESTS=1 OPENAI_TEST_API_KEY=sk-... node scripts/with-mongo.mjs npm run test:llm
  ```
  The reply tests read a chat's connectors, so they need a database; here it is
  the throwaway one.
  The whole file is estimated at $1.98, so it is refused when agents have spent
  more than a couple of cents in the last 24 hours. Without
  `OPENAI_TEST_API_KEY` it uses `OPENAI_API_KEY`, and then needs
  `GEPETEL_DATABASE_URL` to count the spending in; `TEST_DATABASE_URL` is not
  enough. A refusal fails the suite, and nothing is sent.
