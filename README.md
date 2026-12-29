# gepetel

A WhatsApp assistant bot. Express app (TypeScript) backed by MongoDB and OpenAI,
receiving messages via a WhatsApp gateway webhook — either
[whapi.cloud](https://whapi.cloud) or the self-hosted
[wa-gateway](https://wa-gateway-coolify.bogdanripa.com/docs.html).

## Hosting

Runs on the self-hosted Pironman box (a Raspberry Pi 5) as the app `gepetel`, at
**https://gepetel-coolify.bogdanripa.com** (custom domain `gepetel.com`). The
Express app listens on its port directly; the Functions Framework wrapper
(`http("app", app)` in `src/app.ts`) remains only for the Cloud Functions
rollback path (`.github/workflows/deploy-gcp.yml`, run by hand).

The whapi.cloud webhook points at `<base-url>/whapi`; wa-gateway's points at
`<base-url>/wa`. Both routes accept both payload shapes.

## Auto-deploy and environments

Every push to `main` builds the image and deploys it to the Pi
(`.github/workflows/deploy.yml`). `main` is both the development and the
production branch: there is **no staging**. A change is checked before merge by
the unit tests, the DB tests (`npm run test:db`) and, for prompt or model
changes, `node dist/replay.js`; after merge, on production (replays can run in
the deployed container: `docker exec <container> node dist/replay.js`).

## Configuration

Runtime config comes from environment variables (Secret Manager in GCP, `.env`
locally — see `.env.example`):

- `WA_PROVIDER` — which gateway to send through: `wa-gateway` (current) or `whapi`.
  With `wa-gateway` selected but no `WA_GATEWAY_TOKEN` set, sends keep going
  through whapi (and log why) — silence in every group is the worse failure.
- `WHAPI_TOKEN` — whapi.cloud channel token
- `WA_GATEWAY_URL` / `WA_GATEWAY_TOKEN` / `WA_GATEWAY_PHONE_NUMBER_ID` — wa-gateway
  base URL and the number's token from its console
- `OPENAI_API_KEY` — OpenAI API key
- `OPENAI_TEST_API_KEY` — optional: used by replays and one-off scripts instead of the key above, never by
  real chats and calls. Either way they share a $2-a-day budget (`src/agentBudget.ts`; rules in `CLAUDE.md`, *Costs*)
- `MODEL_SHEET` — optional, default `gpt-6-luna`: the model that keeps a group's sheet up to date
  (below). It needs a price in `src/llmUsage.ts`, or no sheet is updated
- `GEPETEL_DATABASE_URL` — MongoDB Atlas connection string
- `ASKED_ONLY_HOURS` — optional, default 24: how long "only when asked" mode lasts in a group
  after he commits to it (the `only_reply_when_asked` tool). While it is on, the reply
  gate lets through only @-mentions and replies to his messages (logged `silent:asked-only`).

### Operator notifications (Telegram)

With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` set, Gepetel messages the owner on
Telegram about things that need a human (MongoDB lost, auto-paused scheduled tasks,
call summaries, …). Without them those notices are skipped and logged; nothing else changes.

One of them is the **out-of-credits alert** (GEP-271, `src/creditsOutage.ts`): the
first OpenAI call that fails with an empty balance opens an outage and sends
"🪫 OpenAI balance is empty" with the first chat it hit; while it stays empty the next
failure 12h or more after the last message sends a reminder (duration, chats affected);
the first successful call sends "✅ OpenAI credits are back". The state is one document
in the `creditoutages` collection (`_id: "openai"`), so restarts don't repeat or lose an
alert. Every client wrapped by `meter()` (`src/llmUsage.ts`) and the main client in
`src/oai.ts` feed it, so background jobs count too. The in-chat "I'm out of credits" line
(once a day per chat, always in English) is separate.

Another is the **retired-model alert** (GEP-309, `src/modelAlert.ts`): the first call that
fails because OpenAI no longer has its model sends one message, once per model
(ARCHITECTURE.md, *Operator Notifications*).

**Catch-up once credits are back** (GEP-272, `src/creditsBacklog.ts`): a message that
fails out of credits and was addressed to him (every 1:1 message; in a group, called by
name or a reply to him — not the follow-up window, not a plain 429) is written to the
`creditsbacklogs` collection, one document per chat, latest 3, nothing older than 24h
(TTL). When the outage closes (the same atomic close that sends "credits are back"), each
chat with pending items gets **one** late turn, one chat at a time, 20s apart: he does what
still stands, with a one-clause apology, or stays silent (`no answer`) if it was overtaken.
A live message in such a chat takes the items into its own reply instead. Taking a chat's
items is a `findOneAndDelete`, so nothing is answered twice across processes or restarts;
a catch-up turn that fails out of credits again puts its items back and stops. A restart
with items pending and no outage open catches up 60s after boot. Logs:
`catch-up-after-credits`, `silent:catch-up-stale`, and `catch-up in <chat>: …` lines. The
note is `prompts/catch-up-credits.txt`.

**Catch-up once the daily limit is raised** (GEP-374, same file and collection): a group
message addressed to him that the daily reply limit blocks is saved there too, with
`reason: "limit"` (no reason means `credits`; the latest 3 are shared). When someone raises
the limit, that group gets **one** late turn right after the announcement, whether or not a
credits catch-up is running. Nothing else starts one: after the UTC midnight reset or a
restart, the next live reply in the group takes the items, and the end of an outage skips a
chat that has only `limit` items. While a group's limit is reached nothing pending in it is
claimed or dropped, `credits` items included (`silent:catch-up-daily-limit`). A turn that
fails out of credits puts its items back as `credits`. Log: `catch-up-after-limit`, or
`catch-up-after-credits` when any item is from an outage. The notes are
`prompts/catch-up-limit.txt` and, for a chat with both kinds, `prompts/catch-up-both.txt`.

### Switching gateways

`WA_PROVIDER` is already `wa-gateway`; the cutover completes itself as soon as the
number is credentialed:

1. Pair the number in the wa-gateway console and set its webhook to `<function-url>/wa`.
2. Put the number's token in `WA_GATEWAY_TOKEN` (Secret Manager in GCP) and redeploy.

To go back to whapi, set `WA_PROVIDER=whapi`.

Inbound events are parsed by payload shape, not by `WA_PROVIDER`, so both
webhooks can point at Gepetel while you switch. Rolling back is the same flip in
reverse.

## Sheets kept up to date

Gepetel can make Google Sheets for a group. When a member asks him to keep one up to date
("ține-l la zi"), he adds to it what people post in the chat, without being named and without
a message to the group.

- **The setting** is per sheet and off by default. Any member turns it on or off by asking him;
  being asked once to update a sheet doesn't turn it on. Only in the group: from a private chat it can't be
  turned on or off. A group can have 3 such sheets. It turns
  itself off when the sheet is deleted or too long to be read whole, and after 30 days in which
  nothing had to be changed.
- **The passes**: at most one every 4 hours for each sheet, and only when people have posted since
  the last one. A pass reads the sheet and up to 200 new messages (with his own posts and
  the few lines before them, only to understand what a message answers), then adds rows and fills empty
  cells. It changes a filled cell only for the person named in that row, and never in a sheet that
  is or was open for editing. It never deletes a row, renames or shares.
- **The ceiling**: all passes together stop at $0.50 in 24 hours. Messages wait, none is skipped.
  They are on `/usage` as `sheetPass:pass`, and each pass that changed something is logged as the
  interaction `sheet-pass`.

The code is in `src/sheetPass.ts`; `ARCHITECTURE.md` has the details.

## Local development

```sh
npm install
npm run dev      # tsc --watch + nodemon on dist/app.js
```

`npm run build` compiles TypeScript to `dist/`. `npm start` runs the built app.

## Tests

`npm test` builds and runs the unit tests; it needs nothing. The suites that
need a real MongoDB (`tests/mongo.test.mjs` and the `*Db.test.mjs` files)
run under `npm run test:db`, which starts a throwaway `mongod`
(`scripts/with-mongo.mjs`, via `mongodb-memory-server-core`; the binary is
downloaded once and cached), runs them one file at a time, and stops it. No
setup, and nothing shared. `node scripts/test-changed.mjs` runs them when
`src/mongo.ts` or another module they cover changes, and CI runs them on every
push to `main` (the `tests` job in `.github/workflows/deploy.yml`, beside the
deploy). They refuse to run, by failing rather than skipping, against a
`TEST_DATABASE_URL` that is not a throwaway (`tests/helpers/testDb.mjs`). See
`tests/README.md`.
