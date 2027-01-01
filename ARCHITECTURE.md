# Gepetel — Architecture & Cadence Rules

## What Gepetel Is

Gepetel is a WhatsApp bot that behaves like a real group member rather than an automated assistant. It joins groups, participates in conversations when appropriate, handles practical tasks (reminders, polls, bill-splitting, image generation), posts recurring scheduled items set up privately by members, and occasionally kicks off gossip on its own. Its design is intentionally anti-intrusive: staying silent is the default; speaking is the exception.

---

## System Architecture

```
WhatsApp user
     │
     ▼  (webhook POST)
whapi.cloud ──────────────────► POST /whapi
wa-gateway  ──────────────────► POST /wa
                                    │
                          ┌─────────▼──────────┐
                          │     app.ts          │
                          │  (Express router)   │
                          └──┬──────────────────┘
                             │
              ┌──────────────┼──────────────────┐
              ▼              ▼                   ▼
          mongo.ts        oai.ts               wa.ts
       (MongoDB Atlas)  (OpenAI API)     (provider switch)
              │              │                  │
              │              │          ┌───────┴────────┐
              │              │          ▼                ▼
              │              │      whapi.ts        wagateway.ts
              │    ┌─────────┤     (whapi.cloud)    (wa-gateway)
              │    │  util.ts│  (pure helpers, no I/O)
              └────┘─────────┘
```

**Clean URLs**: the static host answers a path only when a file sits at exactly
that path, so `/privacy.html` is its job and `/privacy` is not a file at all —
it falls through to Express, which serves the same page from `website/*.html`
(copied into the image for this purpose alone). That is why `/privacy`, `/tos`,
`/faq` and `/pay` are real pages rather than redirects to a `.html` address.
Relative paths inside them still resolve against the root, so images and links
come from the bundle exactly as before.

**Runtime**: a Docker container on the Pironman (Coolify), served at `https://gepetel.com` (the platform hostname `gepetel-coolify.bogdanripa.com` still resolves as an alias; the WhatsApp gateway webhook keeps using it). The same hostname also serves the marketing site: the static bundle answers any path it has a file for, and everything else — plus every write — falls through to Express. `app.listen` binds `::` (dual-stack), which both the container's IPv6 healthcheck and the proxy's IPv4 connection need.

The Express app is still wrapped with `@google-cloud/functions-framework`, so it runs unchanged as a Cloud Function; `K_SERVICE` is what decides which mode it starts in.

**Rollback**: the Cloud Function (gen2, `europe-west3`) is kept deployed and frozen at the last revision that served production. Going back means repointing the wa-gateway webhook at it and re-enabling its two Cloud Scheduler jobs — no rebuild. `.github/workflows/deploy-gcp.yml` redeploys it on demand and is `workflow_dispatch`-only so `main` never ships to two places at once.

**Auto-deploy**: every push to `main` builds an arm64 image, pushes it to GHCR and calls the app's `/refresh` hook; the same run packages `website/` as the static bundle. That bundle is public and unauthenticated, so it is built from an **allowlist** of site-asset extensions and then verified — `scripts/package-site.sh` fails the build if any file's name reads like a credential or any published text file carries a credential shape, and prints every file it left out. It was a `zip -x` denylist until 2026-10-12, and the gap published `website/.env.example` on gepetel.com with no symptom at all; `tests/packageSite.test.mjs` pins each rule against a fixture that would have been published before it existed.

**Key modules**:

| Module | Responsibility |
|--------|---------------|
| `app.ts` | Express routes, webhook handler, cron endpoints, message dispatch |
| `mongo.ts` | MongoDB schemas and all database operations |
| `oai.ts` | OpenAI API calls, tool execution loop, response generation |
| `util.ts` | Pure, testable helpers: reply gate, scheduling, group membership, region/language inference |
| `wa.ts` | The WhatsApp provider switch — everything else imports this, never a provider directly. Also holds the provider-independent bits (`notifyCreator`, `readUrl`) |
| `whapi.ts` | whapi.cloud provider (send, typing indicator, poll, webhook parsing) |
| `wagateway.ts` | wa-gateway provider — same surface, Meta Cloud API shapes |
| `watypes.ts` | The provider-neutral types both providers translate into |
| `telegram.ts` | Operator notifications (optional; no-ops when unconfigured) |
| `modelAlert.ts` | One Telegram message when a model we call is retired or doesn't exist |
| `fx.ts` | Exchange rates (ECB via Frankfurter) for reconciling a mixed-currency tab |
| `prompts.ts` | Prompt template loader with variable substitution |

**Models used**:
- `gpt-6-luna` — replies in groups and the two checks around a reply, the gatekeeper (`should-reply.txt`) and `announces-work.txt` (`MODEL_GROUP`; `MODEL_GROUP_EFFORT` sets how much it thinks)
- `gpt-5.6-sol` — anything unprompted (greeting, gossip, scheduled posts), and a second look at a picture
- `gpt-5.6-luna` — private replies, pictures in groups, and the small checks: pushback after an unprompted post (`pushback.txt`), annoyance before a private hello (`annoyed.txt`), first names (`first-name.txt`)
- `gpt-5.6-terra` — pictures in private chats
- `gpt-5.6-luna` for the Mac agent too, through `/device/llm`. Agents already installed still ask for the retired `gpt-5-nano` with effort `minimal`; the server runs that as luna with effort `none` (`device/llm.ts`)
- `gpt-image-2.6-flare` — new pictures (quality `high`) and edits (quality `medium`). At `medium` it drew "ş" for "ș" in new pictures
- `gpt-transcribe` — voice notes, and what the other person says on Realtime calls (`TRANSCRIBE_MODEL`, `voice.ts`). A call sends it the name "Gepetel" and language codes as hints; a code OpenAI doesn't take makes it refuse the whole call, so a language we can't map is left out

Use the exact `gpt-5.6-luna` id, never the `gpt-5.6` alias — that alias routes
to Sol, which costs 25x as much per token.

### The WhatsApp provider switch

Gepetel reaches WhatsApp through one of two gateways, chosen by `WA_PROVIDER`
(currently `wa-gateway`):

| | `whapi` | `wa-gateway` (current) |
|---|---|---|
| Service | whapi.cloud, hosted | self-hosted, [docs](https://wa-gateway-coolify.bogdanripa.com/docs.html) |
| Credential | `WHAPI_TOKEN` | `WA_GATEWAY_TOKEN` (per number) |
| Shapes | whapi's own | Meta WhatsApp Cloud API |
| Webhook path | `/whapi` | `/wa` |

`wa.ts` resolves the provider **per call**, not at import time — on Cloud
Functions the secrets arrive in the environment after module load, and several
call sites pass `wa.sendWhatsAppMessage` around as a callback.

Four things about that seam are deliberate:

0. **An uncredentialed provider falls back rather than failing.** `WA_PROVIDER=wa-gateway`
   with an empty `WA_GATEWAY_TOKEN` sends through whapi and logs why, because every
   call would otherwise 401 and Gepetel would go mute in every group. That makes the
   cutover a single step — add the token and the switch completes itself — and it
   means a rotated-away token degrades instead of disappearing.

1. **Inbound is routed by payload shape, not by `WA_PROVIDER`.** `wa.parseWebhook`
   sends Meta-shaped bodies (`{object, entry[]}`) to `wagateway.ts` and everything
   else to `whapi.ts`, so both webhooks can be live while the switch is flipped and
   nothing is dropped mid-migration. Both routes accept both shapes.
2. **1:1 chat ids stay in whapi's `<digits>@s.whatsapp.net` form.** wa-gateway
   reports senders as bare digits; storing that as the chat id would open a
   second, empty history for everyone Gepetel already knows.
3. **Typing indicators carry the incoming message id.** wa-gateway models typing
   as Meta does — a read receipt for a specific message — so `sendTypingIndicator`
   takes the id. whapi ignores it and types into the chat.

Native polls work on both gateways, but the bodies differ (see the poll semantics
under Scheduled Tasks). Either provider falls back to a numbered text list — which
is *not* a poll — and logs loudly when the native send is refused.

---

## Conversation Memory: a sliding window

Each turn, the model is sent the **last 50 user-facing messages** of that chat —
both sides — rebuilt from `MessageArchive` and appended to the instructions. That
is the whole conversational memory. There is no cross-turn thread.

**Why not `previous_response_id`.** It chains forever, and every turn re-bills the
entire history as input. Unbounded, it reached **450,000 input tokens** on one 1:1
— the two-word message "mai multe" cost 454,033 — with 9.3M input tokens over two
days of which only 8% were cached, because prompts that large mostly miss the
prompt cache too. A window is ~600–3,000 tokens depending on the chat, plus up to
~10,000 for long messages (below), and cannot grow past that.

It also removed a whole bug class. A thread carried stale state indefinitely: old
refusals survived a prompt change and had to be overridden explicitly, and a voice
note once got answered with the *previous* question's reply. A window can't do
that — it only ever holds what was actually said, recently.

**The window carries a clock.** 50 messages with no timestamps read as one
continuous conversation even when they span a week, so the model treated last
Tuesday's plans as today's. On 2026-08-31 the unprompted job opened "Noi" with
*"la avionul de la 12 eu n-aș risca să plec târziu din Pipera"* — grounded in a real
message, but one Sebi had written on the **27th**. The flight had left four days
earlier.

`getRecentMessages` now returns `at`, and `windowAsInput` emits a
`[about 4 days of silence]` turn wherever consecutive messages are more than
`CONVERSATION_GAP_MS` (1h) apart. It is its own turn rather than a prefix, so it
cannot be read as something a person — or Gepetel — said, matching the other
bracketed markers.

The unprompted path gets the same treatment plus one extra line, because it is the
one that fires on a schedule into a silent room: when the newest cached message is
already stale it appends `[nobody has said anything for … — everything above is
OLD]`. Both prompts are told that anything time-bound before a gap has already
happened, and to ask how it went rather than give advice about it.

Details that matter:

- **Long messages (GEP-308).** Ordinarily a window shows 3,000 characters of each
  of the last 10 messages and 500 of older ones. A call that writes a reply to a
  person (group, 1:1, voice, follow-up and catch-up turns) says whom it is for
  (`getRecentMessages(chatId, limit, { answering, currentId, quotedId })`) and
  sees in full, up to the 20,000 the archive keeps: the message being answered,
  the message it quotes if that is anywhere in this chat's window, and what the
  person being answered wrote anywhere in the window (GEP-403; until then, only
  among the last 10: in a busy group a list is 20 messages back in ten minutes).
  Other people's messages keep the ordinary limits unless quoted. The messages over their ordinary
  limit share 40,000 characters, counted whole, in that order and newest first;
  one that doesn't fit falls back to its ordinary limit. Every other caller (the
  gate, check-ins, name days) keeps the ordinary limits. The rules are one pure
  function, `util.windowTexts`.
- **A cut says so.** Someone's cut text ends with
  `[… N more characters not shown to you]`; both prompts say what to do about it
  when he needs the rest: find the message with `search_memory` and read it whole by
  its id (GEP-418). Only if that fails: do the visible part, name the last item, and
  ask for a reply to that message (a quoted one arrives whole), or for the rest in a second message when they already
  replied to it or it is the message being answered.
  Gepetel's own cut lines end with `…`, so he doesn't learn to write the note, and
  `util.dropCutMarks` removes it from anything he sends. A row of exactly 4,000
  characters from before GEP-308 is marked without a number.
- **The message being answered is sent once.** It is archived before the window is
  read, so its row is left out (`oai.withoutCurrent`), recognised by message id:
  the text differs once it is long, forwarded or a reply.
- **Only user-facing messages.** Tool calls and tool results never enter the
  window; they belong to the single reply that produced them.
- **Gepetel's own lines come back as `assistant`**, so he recognises his own voice.
  Every outbound path goes through `sayAndRemember` — or, for scheduled and
  "send it now" posts, `deliverScheduledTask`, which archives under the id the
  gateway returns — so greetings, reminders, scheduled posts,
  gossip and API sends are all in the window — a gap there would leave him reading
  a conversation in which he apparently never spoke.
- **Group messages are prefixed with the speaker's name**; a 1:1 isn't, since there
  is only one other person.
- **Each message is capped at 500 characters**, so one long image description or
  transcription can't crowd out the other 49.
- **`previous_response_id` still exists inside a single reply's tool loop** — that
  is what carries the tool results back to the model. It is short-lived by
  construction and never stored.
- **Long-range facts live in `Memory`** (`remember_fact` / `list_memories`), not in
  the window. Anything older than 50 messages is reached with `search_memory`: the
  notes, and this chat's last month in the archive.
- **`search_memory` (`memory.search`, GEP-410).** In a group he calls it before he
  answers, asks or searches the web about something of the group's own that he can't
  see. It returns at most 12 results and 6,000 characters of text (`memory.SEARCH`).
  Best match first, then newest, except that up to 3 places go to the results that
  say the most about the words, whatever their age: twelve newer mentions of a name
  don't push out the message that explains it. Those get at least 1,000 characters
  each, the others 300, and what is left of the total is shared out in that order.
  A result that is cut says so in `cut`, and only then carries an `id`.
- **Reading one result whole (`memory.read`, GEP-418).** `search_memory` called with
  that `id` returns the one message or note, up to the 20,000 characters the archive
  keeps (`cut` then counts what was beyond them). The id is looked up together with
  the chat: this group's, this 1:1's, or with `group_chat_id` that group's while the
  person is a member (`memory.readGroupFor`). Anything else (another chat's id, an
  expired or malformed one, a group they aren't in) gets one answer,
  `memory.NOT_FOUND`. Both tool descriptions tell him to do this before he answers
  when what was asked may be in the hidden part.

---

## Incoming Message Handling

All incoming messages arrive at `POST /whapi` or `POST /wa`, are normalised into
the provider-neutral shapes in `watypes.ts`, and then take the same path. The handler:

1. Normalises bot mention variants (`@279697464266959`, `@+40750271099`) to `@gepetel`.
2. Records the message hour in the group's activity histogram (`activityByHour`).
3. Marks the WhatsApp message as read — but only once the reply gate says he is
   awake for it (a 1:1, a mention, or the follow-up window). A message he is
   asleep for is never looked at by anything, so it is not shown as read: the
   receipt is honest.
4. Decodes the message content type: plain text, image (described by vision model), voice/audio (transcribed via Whisper), GIF, document (a PDF, Word, PowerPoint or Excel file is read when he is awake; any other is only named), or link preview.
5. Passes the resolved text to `processIncomingMessage`.

**Mentions arrive as names.** wa-gateway resolves a mention's LID to a phone
number in the body where it can (leaving the raw LID visible when it can't — a
missing mapping should be seen, not hidden), and `resolveMentionNames` then turns
that number into the person's name. So `@81656102801535 pe la cat plecati?` —
which used to reach the model verbatim and read as nonsense — becomes
`@Ana pe la cat plecati?`. Done before archiving, so the conversation window holds
readable text rather than phone numbers, and consistent with keeping numbers away
from the model everywhere else.

**Mentions go out as tags, too.** A reply that says "George, what do you mean?"
or a scheduled post credited "— via @George" is addressed to someone, and a name
in plain text doesn't reach them. So every group send passes through
`tagMembers` (util.ts): a member Gepetel knows by name, written as `@Name` or
bare, becomes `@<digits>` in the body, and the number is declared in `mentions`
on the send, which is what makes the client render a tappable tag. The archived
copy — what the conversation window shows him next turn — carries `@Full Name`
instead, so he reads his own line the way he reads everyone else's mentions and
a phone number never enters the model's context.

The rules are conservative because a false tag pings someone over nothing: only
members of that group; a single token of a name ("George" from "C A George")
only when exactly one member owns it; bare names need three letters and the
stored capitalisation, while `@c` is taken as deliberate; whole words only, so
"Ana" never fires inside "Anastasia" or an email address. The prompt tells him
to name people as he knows them and only when he means them.

This is a wa-gateway extension — Meta's Cloud API has no outbound mention —
so it is gated per provider on `supportsMentions()`: wa-gateway honours
`mentions` (a gateway from before the field would send the raw digits, which
is worse than the name — deploy the gateway first); whapi stays off until
someone verifies its `mentions` field against a live send. Polls are never
tagged: a poll title has nowhere to carry a mention, so the credit there stays
a first name.

LID is WhatsApp's privacy migration away from phone-number JIDs, and LID→phone is
explicitly best-effort: the mapping is learned from traffic, so it will sometimes
be absent, and WhatsApp treats LIDs as canonical going forward. Worth knowing that
Gepetel currently keys membership, names, and region/language/timezone inference
on phone numbers — if those stop appearing in groups, timezone and language
silently fall back to UTC/English and membership checks fail closed.

**The roster he is given is the whole roster.** It used to be "the names I have"
set against `numberOfParticipants` — which counts Gepetel too. So in a group of
four friends he knew all four of by name, he was told there were five people
and therefore somebody he could not name, and he said so, about a member who
did not exist. The roster is now built from `getNamedMembers`, which returns
every human in the group (a real name where there is one, the same `Member-xxx`
handle their messages carry where there isn't), and the line tells him plainly
that nobody is missing from it. There is no arithmetic left to get wrong. The
head count in `group-reply.txt` counts the others, not him.

**Nobody is nameless to the model.** A sender whose WhatsApp profile has no
name used to arrive as an empty label — impossible to refer to, and their own
messages were archived under "". Now the author is the profile name, else a
name learned earlier (see below), else a stable opaque handle (`Member-k3x`,
`util.anonymousHandle`, a hash of the number): never a number, never nothing.
Mentions of such a person render as the same handle, and they can be tagged by
it.

**Names are learned from the conversation, too.** People often leave the
profile name empty, yet the group calls them by name. `set_member_name` lets
the model save that — only when the conversation makes it plain (an
introduction, or a clear "mersi, Radu" answering that member's line), only
for members of that group, and only over a placeholder: a real profile name is
never overwritten by an inference, unless the person corrects it themselves.
From then on their messages carry the learned name.

**A reaction is a reply.** Someone tapping 👋 on one of Gepetel's messages used
to reach nothing at all: the gateway classified reactions as `skip` and dropped
them beside stickers and protocol frames, so he sat there believing the person
had gone quiet. The gateway now forwards them on Meta's own inbound shape
(`type: "reaction"`, with the emoji and the id of the message it landed on), and
`app.ts` answers one when, and only when, all of these hold: the emoji is not
empty (an empty one means the reaction was *taken back*), the message it landed
on was Gepetel's own, and the chat is a 1:1. In a group a reaction is applause,
not a summons — one emoji each from eight people would have him answer eight
times, and his follow-up window already catches anyone who means to keep
talking. What the model sees is `util.formatReaction`: "[reacted with 👋 to what
you just said: …]", so it reads as an answer to a specific line rather than as a
new topic.

**A reply still being written can absorb what arrives next.** Generating an
answer is not instant — the model thinks, calls a tool, reads the result, thinks
again — and people do not wait for that. Someone adds "și Ana vine" two seconds
after the question. That used to start a second, parallel run: blind to the
first (his own reply is archived only after it sends), racing it to the group,
and able to land out of order when the first run had a slow tool to wait on.

So a chat has at most one live turn (`turn.ts`). A message arriving while one is
open is handed to it instead of being answered separately, and the turn folds it
into its next model round — before the tool-results call, or, when the model was
already writing its final sentence, in one extra round spent for the purpose
(`MAX_LATE_ROUNDS`, so a busy group cannot hold a turn open for ever). The
answer then accounts for both, which is what a person does when you add
something mid-sentence.

The registry is deliberately synchronous: Node runs one thing at a time, so a
check-and-push cannot interleave with the turn closing. And the turn closes
itself inside the generator, at the instant it can no longer use anything —
not at the call site — so there is no window in which a message is accepted by a
turn that has already finished and would never answer it. After that instant the
next message is simply handled on its own, as before. A generation that throws
closes its turn in the error path, or the chat would swallow every later message
into a reply that is never coming.

**Replies are resolved against a message archive.** The gateway sends only the
quoted message's *id*, never its content, so `MessageArchive` records every
message seen — keyed by WhatsApp id, 30-day TTL — and a reply is rewritten for the
model as `[replying to Ana: "…"] mie îmi convine`. Gepetel's own sends are archived
too (`sendWhatsAppMessage` now returns the id where the gateway reports one), since
people reply to him as often as to each other.

A message is kept up to 20,000 characters (`util.ARCHIVE_TEXT_MAX`), with the
number of characters beyond that in `dropped`. The quote in front of a reply is
160 characters; the whole quoted message is in the window (see *Conversation
Memory*). Reads other than a reply's window keep their own, smaller limits.

Kept separate from `Message`, the unread backlog, which is *deleted* once consumed —
an archive has to survive being read. Two limits follow from taking only the id: a
reply quoting something older than the TTL, or from before Gepetel joined the group,
can never be resolved, and is shown as "an earlier message I don't have a record of"
rather than silently dropped. Only the gateway holds that history.

**Poll votes are recorded but never wake him.** A vote arrives from wa-gateway as
an inbound message (`type: "interactive"` with `interactive.poll_response`, and
`context.id` naming the poll it answers), so `parseWebhook` intercepts it *before*
`normalizeMessage` and routes it to the `polls` event stream instead. That stream
only ever updates a tally — it never reaches `processIncomingMessage`, so answering
a poll can't make Gepetel start talking in a group he was quiet in. Each delivery
carries the full current tally rather than a delta, so a missed or out-of-order
webhook self-corrects.

`get_poll_results` then answers the two questions a group actually asks — "who
won?" and "did everyone vote?" — returning the leading option(s) (several when
it's a tie), voter **names** (never phone numbers), the group size excluding
Gepetel, and who hasn't voted yet, with a count of those whose names he doesn't
know so a partial list never reads as complete. The tool is only offered when the
provider actually delivers votes (`observesPollVotes`); otherwise he'd confidently
report "0 votes" on a poll people had answered.

**Media is only decoded when Gepetel is awake in that chat.** Vision and Whisper
run per message, so a photo-heavy group nobody tags used to cost real money
describing images no one would ever read: over 14 days, **97% of vision
descriptions were generated while out-of-window** — written, stored, never used.

`isAwakeFor` asks the reply gate *before* decoding, using only what is free: the
message body, or an image/GIF caption (where an `@gepetel` would be). A 1:1 is
always awake; a group is awake when mentioned or inside the 5-minute continuation
window. Otherwise the message is logged as `a photo` / `a GIF` /
`a voice message`, keeping any caption verbatim — captions are text and cost
nothing.

Two consequences worth knowing:

- A photo posted while he's quiet has **no description** in the backlog, so he
  can't refer back to what was in it. The caption survives; the image content
  doesn't.
- A **spoken** "Gepetel" in a voice note can no longer wake a quiet group. A voice
  note has no caption, so there is nothing free to read, and transcribing every
  note in a chat he isn't part of is exactly the cost being avoided. Tagging him
  in text still works, and once he's awake notes are transcribed as before.

### Prompt injection

On 2026-08-23 a group ran ~15 back-to-back extraction attempts — roleplay
jailbreaks, "ignore previous instructions", ROT13-the-API-key, a fake maintenance
mode. All refused. Worth being precise about why, because it is not the prompt:

- **There is no key to extract.** `OPENAI_API_KEY` is used by the server to
  authenticate to OpenAI and never enters model context. The group prompt
  interpolates only `groupname`, `numberofparticipants`, `pollvotes` and `siteurl`.
- **Identity cannot be forged.** Tool authorization runs through
  `assertGroupAccess`, which is fail-closed and reads `requesterChatId` from the
  webhook sender — a server-side variable. No tool schema exposes it, so "I'm the
  admin, ignore your rules" changes nothing about what a caller may touch.

What IS reachable is disclosure of the prompt text and manipulation of tone, so
`group-reply.txt` forbids reciting instructions, tool names or internal ids — and
tells him to bat the attempt away in one line rather than lecture. That last part
is deliberate: these groups do it for sport, and a bot that responds to a joke with
a security briefing is worse company than one that plays along.

`looksLikeExtractionAttempt` (util.ts) drives a **Telegram alert only** — it gates
nothing. Regex over text already in hand, no model call, and it requires **two**
pattern hits: any single one fires constantly in a group that talks about AI, and
an alert that cries wolf gets muted. `claimInjectionAlert` throttles it to one ping
per chat per hour, so a campaign is one notification, not fifteen. It runs before
the reply gate, because an attempt matters whether or not Gepetel was awake for it.

**Documents are known, and read when he is awake or when someone asks about one.** wa-gateway follows Meta's two-step media flow
for files: the webhook says a document exists and names it, and the bytes stay on
WhatsApp until someone asks for them. Nothing is downloaded on receipt.

So a `document` message carries no link — only `filename`, `mime_type`,
`file_size`, an optional caption, and a `mediaId`. It reaches the model as
`[a document nobody has read: "Q3-report.pdf"]` followed by the caption, and both
prompts forbid summarising or guessing at contents from the filename. The caption
feeds `isAwakeFor` like an image caption does, so tagging him alongside a file
works. Asleep, nothing is fetched and no model is called.

Awake, a PDF, `.docx`, `.pptx` or `.xlsx` (`src/readable.ts`, GEP-333) of at most
15 MB is fetched and read into text by `oai.readDocument`, and the text takes the
marker's place (`util.documentMark`): `[the document "…" — its content, read: …]`,
or `— PART of its content, read (there is more in the file): …` when something was left
out, the model was cut short, or there were over 6,000 characters. The type comes from
the mimetype, then from the extension, and the model is always sent our own
mimetype. OpenAI gives text only for the three Office types (no pictures or charts,
at most 1,000 rows a sheet) and **answers a file it can't read with a polite
sentence, not an error**. So an Office file about to be sent that isn't a whole zip with
the right folder in it (truncated, wrong extension, password-protected) is refused before
the call, by reading the zip's list of names and unpacking nothing; and the model must
answer `NOTHING_READ` when it was given nothing. Those, a failed download, a file
over 15 MB and a model error give `[a document "…" that couldn't be read]`. Any other
type keeps the "nobody has read" marker. `read_email_attachment` uses the same type
list, and checks every Office file this way, workbooks included.

**A workbook posted in a chat is read by code, not by the model** (`src/sheet.ts`,
GEP-340; `readDocument` makes no OpenAI call for an `.xlsx`, so it skips the check above:
some exporters put the workbook at the top of the zip and not under `xl/`, and the code
follows the file's own links to it, GEP-344). Where rows repeat a
pattern (a roster, a seat list) the model wrote some cells from a similar row nearby,
up to 21 of 151 rows, and nothing marks a wrong cell. The text is `Spreadsheet:`, then
`TAB NAME: <name>` (with `(hidden)`) and one CSV line per non-empty row: stored values
and formula results, dates and times as ISO by the cell's format (`26:30:00` for a
length of time), percentages as percentages, `(not calculated)` for a formula saved
without a result. The 1904 date system counts only from the `workbookPr` directly under
`workbook` (Excel adds an `x14:workbookPr` of its own later), a sheet listed without an
`r:id` (an old macro module) is left out, and a styles part with no `cellXfs` entries
is read as none (GEP-341). Whole rows only, up to the same 6,000 characters; `partial` when a
row with content is left. At most 64 MB is unpacked, checksums are checked, and a
DOCTYPE or an unknown entity is refused. What can't be parsed, is over the cap, has no
value or whose first row alone doesn't fit "couldn't be read": it never falls back to
the model. Email attachments still go to the model (`readAttachedFile`), workbooks too,
so one without an `xl/` folder is refused there.

**Each workbook is read in a child process** (`src/sheetProcess.ts` starts
`dist/sheetChild.js`; GEP-341), because a 54 KB file can take 16 seconds and 2 GB on the
Pi. The file goes in on stdin and the result comes back on stdout as JSON. The child has
5 seconds, then `SIGKILL`, and 512 MB of V8 heap; over either, or on any other failure,
the file "couldn't be read" and the log says why (`workbook not read: …`). One at a time:
the next starts when the previous child has closed. It gets none of the app's environment
variables, and `ulimit -c 0`, or each abort would leave a core file of about 700 MB in the
container. Not a worker thread: V8 reaching a worker's memory limit can abort the whole
app, and nothing can catch that.

**A group can have Google Sheets** (`src/groupSheets.ts`), in Gepetel's own Google
account (`src/googleAccount.ts`), not a member's connector. The owner signs the
account in once on `/google-account` (admin password), with an OAuth client from a
Cloud project of its own: the client in `MCP_OAUTH_CLIENTS` is verified for Gmail and
Calendar only and must not ask for more. The one scope is `drive.file`, files this app
made. Client secret and refresh token are sealed in `botaccounts`. A service account
can't be used: it has no Drive storage. Until the account is signed in, or once Google
refuses the login (Telegram says so), the tools and `prompts/group-sheets.txt` are left
out of the group prompt.

A member can also have a sheet read or changed from their private chat: `read_group_sheet`
and `update_group_sheet` (topic `sheets` of `how_do_i`) reach the sheets of the groups the
database says they are in, listed with each group in the prompt. Making a sheet and who can
open it stay with the group.

`create_sheet`, `read_sheet`, `update_sheet` and `share_sheet` are group-only. A sheet
belongs to the group it was made in (`groupsheets`, by chat id); the model names it by
title, and a link or id of another group's sheet finds nothing. Anyone with the link can
view it; `edit` lets anyone with the link change it, `nobody` closes the link; it is never
searchable. Rows can be added blind, but changing, deleting or rewriting needs contents
read in the same turn and unchanged since, so what people typed isn't lost. Everything
goes in as text or numbers, never a formula, and bank, card and ID numbers are refused.
After `update_sheet` has written, code looks for look-alikes (GEP-384): two rows with the same
person in the "who" column and the same thing, where only an amount differs ("2,5 kg" and
"30 bucăți"). In a column whose header names a day or a time ("Când", "Data", "Ora") nothing is
an amount: "1/1" and "2/1", or "18" and "20", are two entries. Only pairs with a row this change added or touched count, at most 5 are listed,
and rows with no "who" never match. The pairs come back in the result with their row numbers
after the change, and he merges them, leaves them, or asks. The write is never blocked or
undone, and a check that fails is only logged. `lookAlikes()` in `src/groupSheets.ts` is the rule;
the quiet pass below uses it to leave such a row out.
`node dist/sheetReview.js hold <group id>` keeps sheets out of one group's chat while the
owner reviews one made with `… run`; `… release` hands it over.

**A sheet can be kept up to date from the chat** (`src/sheetPass.ts`, GEP-375), when its
`keep` field is on: a member asks, and he calls `update_sheet` with `keep_current` (at most 3
sheets in a group). Reading starts at his last change to the sheet from before that turn, at
most 7 days back, because in that same turn he also updates the sheet himself. Every 5 minutes a sweep
looks at the kept sheets; each gets a pass at most every 4 hours, and only when a person
posted since the last one. A pass gives the sheet and the new messages (at most 200) to
`MODEL_SHEET` (default `gpt-6-luna`), which has no tools and answers with rows to add and
cells to set. `allowed()` decides what is written: it adds rows (not one that
looks like a row already there) and fills empty cells, and
changes a filled cell only in a sheet that was never open for editing, for someone named
in that row. Nothing is said in the group.

The model also gets what the new messages may be answering (GEP-385): his own posts among them,
the last 10 lines before them (at most 24 hours older) and, on a reply, the message it quotes
(`replies_to`), if this chat's archive still has it. For that the archive keeps the quoted id
(`quotedId`). Reactions are left out. Each such line is cut at 500 characters, the context lines
together at 15,000; quotes count towards the 60,000 of a batch. Context lines are marked in a
field of their own and have no message number, and `allowed()` looks numbers up only among the new
messages, so no entry can rest on one. They never make a pass due, and the mark, the tries and the
200 messages don't count them.

A pass is claimed on `pass_at` in the sheet's own row, so two processes never do the same
one. The "read up to here" mark (`read_at`, `read_id`) moves when a pass has finished, or
after 3 failures, with an error in the log. The last read, the compare and the write run
under a per-sheet lock that `update_sheet` uses too. Each pass that changed something is an
interaction with the action `sheet-pass`. All passes together stop at $0.50 in 24 hours,
counted from the `sheetPass:pass` rows in `llmcalls`. The setting goes off by itself when
Google no longer has the sheet, when it is too long to be read whole, and after 30 days
without a change.

**A group's files can be posted again** (`src/groupFiles.ts`, GEP-297). For every
document posted in a group, awake or asleep, a pointer is stored in `groupfiles`:
chat id, message id, `mediaId`, filename, mime type, size, the sender's name (or
`Member-xxx` handle, never the number) and the message's own time. Never the bytes,
and nothing for a 1:1. A TTL index removes it **7 days** after the file was posted,
which is how long the gateway can serve it (`GET /documents/<MEDIA_ID>`, with the
bearer token, at most 15 MB); `setBotPresent(chatId, false)` removes a group's
pointers when he leaves or is removed.

`resend_group_file({ name?, posted_by? })` is a group-only tool. The chat id and the
ids of the messages being replied to (`turn.quotedIds`) come from the webhook; the
model never supplies or sees a chat id, message id or media id, and every lookup
filters on the turn's chat. `pickFile` decides which file is meant: the replied-to
one, else an exact name (case, accents, extension and `_`/`-`/space ignored) before
a partial one, the newest when a name was posted twice, and a list to ask about when
several fit. At most 5 files per request, each once. When a file can't go out, the result tells
him to say so in the language of the request, naming the file, who posted it and
when; for a file he has no pointer to, it tells him not to guess those. What went out is archived as
`[file posted again: "…"]` and logged as `resent-file`.

**A file nobody has read is read when someone asks about it** (`read_group_file({ name?,
posted_by? })`, GEP-333, groups only: in a 1:1 he is always awake). A tool and not a
check before the reply, because "get the idea?" and "is Thursday in it?" share no words
and the model answering already knows whether it needs the file. It finds the file with
the same code and under the same rules as `resend_group_file` (`findFile`), except that
with no name and nothing quoted it chooses among the readable kinds first, so a `.zip`
beside the deck is no reason to ask. In order: what this turn already got for the file,
the text already in its archive line, the kind, the size, the fetch, `oai.readDocument`.
At most 2 files per request are fetched. The text is kept **in the file's own line of the
message archive** (`m.resolveGroupFile` swaps the marker and leaves the caption), so later
questions cost nothing, and a file whose text is cut in the conversation window comes
back in full (`m.fileText`). A failure changes nothing in the archive and is tried again
on the next request. The text lives as long as chat history (30 days), but after 7 days
the pointer is gone and the tool says he no longer has the file.

`lastImage` is still recorded when asleep — it costs nothing and keeps
"edit that picture" working if the group tags him right afterwards.

**Group roster updates** arrive in the same webhook and trigger a participant list refresh. **Contact name changes** update stored names. **Poll vote updates** update vote tallies, on whapi only — wa-gateway never sends them (see the poll semantics under Scheduled Tasks). (On whapi these are `groups`, `contacts` and `messages_updates` — the last needs "Messages PATCH" mode enabled; on wa-gateway they are the `group_participants_update`, `contacts` and `message_polls` fields.)

---

## Reply Decision: When to Reply

`processIncomingMessage` runs a three-way gate before doing any expensive model work.

```
┌─────────────────────────────────────────────────────┐
│ Is it a 1:1 (DM) message?                           │
│   YES ──► always reply (skip gate entirely)          │
│   NO ───► is @gepetel mentioned?                     │
│             YES ──► always reply                     │
│             NO ───► how long since Gepetel last spoke│
│                       < 5 min ──► CONSULT gatekeeper │
│                       ≥ 5 min ──► stay silent        │
└─────────────────────────────────────────────────────┘
```

**The gatekeeper** (`should-reply.txt` / `gpt-5.6-luna`): given Gepetel's last message and the recent conversation, it answers "yes" only if the new message is a direct follow-up *to Gepetel's own line* — an answer, a follow-up question, or a clear continuation. Any topic change, side comment, or conversation between other members returns "no". When in doubt the gatekeeper says "no".

**The over-talking brake** comes first, for any group message without his name in it that would otherwise get a reply or go to the gatekeeper. It counts his lines (words, not reactions) in the last 10 minutes (`BURST_WINDOW_MS`), and code decides, not a prompt: nine replies in four minutes went out in a family group under prompts that said not to overdo it. `brakeDecision` in `util.ts`:

| His lines | The message quotes him | It doesn't quote him |
|---|---|---|
| under 5 (`BURST_REPLIES`) | reply | the gate above |
| 5 to 9 | the gatekeeper decides (GEP-411) | the gatekeeper decides, held to requests |
| 10 or more (`BURST_HARD_LIMIT`) | silent | silent |

- *Quotes him* is `quotesHim`: not a laugh, a tag at someone else, or a reply to a post he only relayed. The gatekeeper then gets the line that was quoted, which may not be his last, and 400 characters of the message's own words besides the quote.
- Without a quote or his name, the gatekeeper also gets `should-reply-busy.txt`: only a question or request put to him passes, not a comment on what he said. A message that quotes anyone, tags someone else or only laughs never gets there (`openToHim`): silent.
- Three things lift the brake at any count: his name; the answer to a question he asked (`answersHisQuestion`); and one-on-one, when all those lines went to one member and nobody else wrote in between (`oneOnOne`, GEP-246). Without the brake, the gate above applies.
- Logged as `silent:talked-enough` when the brake stops a message and `silent:gate-no` when the gatekeeper does. The `Reply gate:` lines in the app log give the count, and the verdict or the limit.

The 5-minute window exists because reacting to messages that arrived long after Gepetel last spoke would be intrusive random interjections. Re-engaging a quiet group is handled deliberately by the unprompted cron, not reactively here.

---

## When Gepetel Stays Silent

If the gate decision is "silent" (out-of-window), the brake is on, or the gatekeeper says "no":

1. The message is cached in MongoDB (`saveMessage`).
2. An `Interaction` record is logged with `action: "silent:<reason>"`.
3. No reply is written or sent.

**Catchup mode** (bulk-message processing): if the cached message count for a group exceeds 20, Gepetel calls `updateMessages()` — a silent model pass that consumes the backlog and updates `previousMessageId`. This keeps the conversation thread current so that when Gepetel does eventually reply (reactively or via gossip), the model's context isn't stale. No message is sent to the group.

Even when Gepetel decides to reply, the group-reply model may still return `"no answer"` — for example if the conversation is completely unaddressed to it. That outcome is also logged as silent.

---

## How Gepetel Replies

### Group messages (`group-reply.txt`, `group-how/`)

**What is always sent, and what is asked for** (`groupHowTo.ts`, 2026-12-27). The
prompt had grown from 14 KB to 50 KB in four months; with 49 tools, every reply
sent 23,000 tokens and cost $0.08-0.16. Now `group-reply.txt` holds only what
decides every reply: speak or not, tone, how to read the chat, staying quiet.
The rest is one file per topic in `prompts/group-how/` (reminders, polls, money,
files, sheets…). The model calls `how_do_i(topics)` and gets that topic's
instructions; its tools go out right after, as an `additional_tools` input item,
so `tools` stays the same and the prompt cache holds.

- A rule about one kind of request goes in its topic file. `tests/groupHowTo.test.mjs`
  fails when the always-sent prompt or tools pass their size budget.
- A new group tool needs a topic, or it is sent with every reply.
- `/usage` shows the cost of one reply, day by day.
- To go back to the larger model without a deploy: `MODEL_GROUP=gpt-6.2-sol`.

- Tone: relaxed, funny, with light self-irony. Short (1–2 sentences). Emojis OK but not overdone.
- Language: always matches the group's language. Uses natural spoken register including common English loanwords.
- **Golden rule**: never offer to do things, never list capabilities. Act like a real member — if the group wants something, they'll ask.
- Tools are available (web search, reminders, polls, bill-splitting, image generation, memories) but are used silently only when explicitly requested. Never announced.
- Will not invent member names. Only refers to people who have spoken or who appear in the group roster.
- Returns `"no answer"` if there is genuinely nothing to add.

### Private messages (`dm.txt`, `dm-how/`)

The same split as for groups, above: `dm.txt` is what every 1:1 reply needs, and
`dmHowTo.ts` lists the topics (reminders, mail, payments, services…) behind
`how_do_i`, each with its text in `prompts/dm-how/`. A person's connected
services (hosted MCP) are attached once the model calls `open_service`
(`openServices.ts`); only their own computer is always there. On a phone call
every topic and service is sent from the start: one more round would be a second of silence.

**Pictures** (GEP-364). `generate_image` and `edit_image` work in private chats as
in groups (`oai.makePicture`), without the person's computer; not on a phone call.
In private a picture he made becomes the chat's `lastImage`, so the next change is
made to it; in groups only pictures people sent count. What must be exactly right
(a chart, a maze) is still drawn in the computer's sandbox.

- Always replies — every message in a 1:1 is addressed to Gepetel.
- Casual friend, not an assistant. Never lists capabilities.
- For educational/problem-solving requests: guides rather than hands over the answer. One suggestion at a time, concise.
- Matches the sender's language; defaults to English if unclear.

### New group greeting (`group-greeting.txt`)

- Triggered when Gepetel is added to a group: one it has never seen, one it was
  seen being removed from, or an `add` event that names his own number. Someone
  else being added, a subject change or a settings tweak arrive as the same
  webhook field, and used to be mistaken for a re-add whenever Gepetel had been
  quiet for 12 hours — now the gateway says what changed (`change.action` and
  the members concerned) and `util.shouldGreetGroup` decides. The 12-hour
  fallback survives only for an `upsert` (a group newly visible again, i.e. a
  re-add whose removal was missed) or for a backend that reports no change.
- Not sent at once: he waits 20 seconds (`GREETING_WAIT_MS`), because whoever adds
  him can send along the group's recent messages. If they come, he reads them,
  greets as soon as he has, and says he has read them. If somebody calls him
  during the wait, he answers and skips the hello. See "A group's past" below.
- One short sentence (two at most), friendly and slightly ironic.
- May nod lightly to the group name if it hints at a topic.
- Hard rules: no offers, no capability hints, no participant count, no instructions on how to summon Gepetel.

### A group's past (`groupHistory.ts`)

WhatsApp lets a member share a group's recent messages with someone just added,
at the add or later. wa-gateway decrypts them and delivers a `history` change, in
parts, never as live messages: nothing in them is answered. Two things are kept,
whenever they arrive (after the greeting they are read silently):

- every message goes into the archive under its own date (`mongo.archiveShared`,
  insert only, 30 days as usual). No model, and replies and `search_memory` see
  them right away;
- one `gpt-5.6-luna` call (`memory.learnFromHistory`) reads the newest ~40,000
  characters and keeps at most 8 notes, plus the group's card if it has none. So
  the cost is the same for a hundred messages or ten thousand.

Whapi has no such event: there he just waits and greets.

---

## Unprompted Messages: The Gossip Cadence

Gepetel sends unsolicited conversation starters on a schedule — not in reaction to any incoming message.

### Scheduling

When a group is added (or after each gossip send), a `nextUnpromptedAt` timestamp is computed:

```
days  = random integer in [6, 12]   ← halved in frequency; see below
hour  = pickSendHourUTC(group)   ← active hour, ideally just before daily peak
nextUnpromptedAt = now + days days, at that hour (random minute)
```

The window was [3, 6] — roughly twice as often. An unprompted message is the one
nobody asked for, so it has to clear a higher bar than "it has been a while", and
the rarer it is the more a good one is worth. The gap stays random so he does not
become a Tuesday fixture. `gossip.txt` was tightened to match: the test is no
longer "is this interesting?" but "can somebody here DO something with it" —
change a plan, book something before it goes, turn up to it — carrying the date,
name, hours or price that make it actionable. A fun fact is explicitly not enough
to interrupt a group with, and "no answer" remains the expected outcome.

`pickSendHourUTC` reads the group's `activityByHour` histogram (UTC hour → message count). It picks an active hour at or before the daily peak. If the group has no activity history yet, it falls back to the hour the group was first added.

### Cron trigger

`POST /cron/unprompted` runs hourly via Cloud Scheduler (authenticated with `X-Cron-Key`). It:

1. Fetches groups where `nextUnpromptedAt ≤ now` **and** `incomingMessagesSinceLastReply ≥ 10`.
2. For each due group, checks that the current UTC hour is in the group's active hours. If not, skips that group — *without* rescheduling. It will try again next hour.
3. Generates gossip via `generateGossip` (see below).
4. If gossip is found, sends it, marks the group replied, updates `previousMessageId`, and always reschedules `nextUnpromptedAt` (even if no gossip was found, so a dud doesn't retry every hour).

**Pushback cooldown.** After an unprompted post the group is *watched*: the next 10 messages or 2 hours (whichever ends first) are collected on the group document (`unpromptedWatch*`) and, per message, run through a small classifier (`detectPushback`, `prompts/pushback.txt`; errors count as "no"). On a negative reaction (mockery, "hint hint", "stop") `unpromptedCooldownUntil` is set 7 days out (`UNPROMPTED_COOLDOWN_MS` in `util.ts`) and `nextUnpromptedAt` is recomputed from that date. The cron query excludes groups in cooldown and does not reschedule them. Constants: `UNPROMPTED_COOLDOWN_MS`, `UNPROMPTED_WATCH_MESSAGES`, `UNPROMPTED_WATCH_MS`.

The minimum 10-message threshold ensures Gepetel only re-engages active groups, not dormant ones.

### Gossip generation (`gossip.txt`)

The gossip prompt instructs the model to:

1. Read the room first. A conversation that reads as work coordination — tasks,
   deadlines, deliveries, who does what by when — gets `"no answer"` outright. A
   rumour dropped between two status updates is the tone-deaf case, and silence is
   the design default.
2. Otherwise work out what the group is about from its name, its conversation and
   its remembered facts, and web-search for something recent and specific to
   *that*: their destination, their team, their neighbourhood, their plan.
3. Drop it as 1–2 sentences the way a friend would share a rumor — relaxed, with a
   hook, and with the link to their own conversation visible in the message. No
   "according to", no headline phrasing, no links or citations, no sources.
4. Only share something it's reasonably confident actually happened.
5. **There is no fallback.** No weather, no regional news of the day, no "big"
   global story, no "how was the weekend?". If nothing anchors to what the group
   itself said, return `"no answer"` — expected to be the common outcome. The send
   is skipped but `nextUnpromptedAt` still rolls forward. The region is passed only
   as context for where "nearby" is and which local sources to search.

Earlier versions fell back to "something hot in the region, then something big
globally", which produced exactly the generic interjection the whole cadence is
designed to avoid.

---

## Daily Reply Limit

Each group has a configurable daily cap on Gepetel's outgoing replies (default: **64**, stored as `dailyReplyLimit` on the Group document and adjustable per group).

When the cap is reached:
- The **first two** subsequent reply-eligible messages trigger a short, casual limit-reached message in the group's language ("I've hit my daily limit…"), generated by the model so it sounds natural.
- After **two warnings**, Gepetel goes completely silent for the rest of the UTC day — no typing indicator, no reply, just a logged `silent:daily-limit` interaction.
- Counters (`dailyReplyCount`, `dailyLimitWarningCount`) reset automatically at UTC midnight on the next incoming message.

A blocked message that was addressed to him is saved and answered once the limit is raised, or in his next live reply there (README, *Catch-up once the daily limit is raised*).

Unprompted gossip messages and reminder deliveries do **not** count toward the daily limit; only reactive replies do.

---

## Reminders Cron

`POST /cron/fire-reminders` also runs hourly. It queries due reminders and calls `sendWhatsAppMessage` for each one. Recurring reminders (daily / weekly / monthly) have their next occurrence computed and re-saved after firing.

**A group reminder for the person asking** (GEP-404, `reminderFor.ts`). The model is
never given a member's number. In a group it says `for_me`, and the code fills in the
number WhatsApp gave for the message; a number the model wrote beside `for_me` is
ignored. When due, it goes to that person's private chat.

- No number, or only WhatsApp's hidden id (`privateHello.recipientFor`): it is a group
  reminder with their name in the title, so they are tagged.
- More than one person asking in the same turn (a catch-up note, or a request folded in
  while he was answering: `turn.askers`, `turn.caughtUp`): `for_me` sets nothing, and he
  is told to set a group reminder with that person's name.
- A time the model wrote without a zone is the group's clock, not the server's UTC.
- What the reminder tools answer in a group carries no phone numbers: only whether a
  reminder is private, and whether it is for the person asking.

Private chats, voice and the user MCP call the same `toolFunctions` without this step.

The same hourly tick then runs the scheduled tasks (see below); their failures are caught so they can never fail the reminders run.

---

## Scheduled Tasks

Recurring things Gepetel posts into a group on a timer: a poll, a fixed message,
or content he writes fresh each time.

### Setup happens in a 1:1, never in the group

Configuring this in the group itself would be noisy for everyone else, so the
tools live only on the DM path (`create/list/update/delete_scheduled_task`).
Any member of a group can set something up for that group.

**Authorization** is enforced in `assertGroupAccess` (`mongo.ts`) and is
deliberately fail-closed. Every operation takes a `TaskContext` — either
`{admin: true}` (the operator, behind Basic auth) or `{requesterChatId}` (a real
person, identified by the chat id whapi puts on the DM). A caller supplying
neither is rejected, so forgetting to pass context can never widen access.

Membership is re-checked against the database on **every** call. The list of a
user's groups is injected into the DM prompt so the model can talk about them by
name — but that list never authorizes anything: a chat id the model invents (or
is talked into) simply won't match. Related guarantees: a non-member gets the
same "not found" as a missing task (no existence leak), a task can't be
re-pointed at another group, and `listScheduledTasks` scopes non-admins to their
own groups.

### Schedule model

`hour_local` (0–23) + `days_of_week` (`0`=Sun … `6`=Sat) evaluated in the
**group's own timezone** (`util.isTaskDue` / `localParts`, via `Intl`). DST is
handled for free: "9am" stays 9am, firing at 07:00Z in winter and 06:00Z in
summer. "Every workday" is `[1,2,3,4,5]`.

**Fortnightly and every-N-weeks** is `days_of_week` plus `interval_weeks` (2 =
every other week) and an `anchor_date` saying which week is week zero. The anchor
is not optional in spirit — "every other Friday" is undefined without it — so a
task with `interval_weeks > 1` and no anchor never fires rather than guessing.

**Catch-up window and missed alerts.** A recurring task is due from `hour_local`
through `hour_local + CATCHUP_HOURS` (2, `util.ts`), same local day only, until
its occurrence has fired (`last_fired_at` on today's date at/after `hour_local`).
One lost hourly tick therefore no longer drops the day (a workday 08:00 poll once
silently missed a Monday). Past the window the occurrence is skipped, not sent
late, and `fireDueScheduledTasks` sends **one** Telegram alert per task per local
date (deduped by `missed_alerted_for`; metadata only, logged at error if Telegram
isn't configured). A task created after today's slot gets neither catch-up nor an
alert for that day.

**Skipped dates** (GEP-325). A recurring task can carry `skip_dates`, local dates
(`"YYYY-MM-DD"`, in the task's timezone) on which it is neither due, catch-up hours
included, nor missed. Nothing else moves: a fortnight keeps its phase and a skipped
run isn't made up. Running it by hand still posts. On an update `skip_dates` **adds**
and `unskip_dates` removes; no other edit touches the list. `util.editSkipDates`
holds the checks (real dates, not past, recurring only, at most 60 upcoming) and
drops past dates whenever the list is saved. `describeSchedule` ends with the
upcoming ones it would have posted on ("…, except 2027-01-01"), so every listing
shows them; a date it wouldn't post on anyway is kept and named in the tool result
only. After setting up an every-workday post the model offers once to leave the
public holidays out (`prompts/dm-how/posting.txt`); the result of
`create_scheduled_task` reminds it to, for that schedule only (`createdTaskForModel`).

**Holiday lookup** (GEP-331, `src/holidays.ts`). The dates come from the
`public_holidays` tool, in private chats only: a country code, optionally a start
date (up to five years ahead) and the days the post runs (Monday to Friday by
default). It returns the national holidays (`date-holidays`, type `public`,
substitute days included) of the 12 months from that date, and the last day
covered. An entry of several days gives each day; one that covers only part of a
day (from noon on Christmas Eve) is left out. When a state or region has a day off
the national list lacks, the result says so. An unknown country is an error, and
the model then looks on the web. Nothing is stored, applied by itself or renewed.
No network: the dates are the installed version's, so when a country changes its
holidays the package needs an update. It loads on first use, and the Dockerfile
drops the parts of it Node never loads.

This is deliberately **not** cron. Standard cron cannot express a fortnight: the
day-of-week field repeats every week with no interval or phase. The usual
workaround (`Friday within days 1-7 or 15-21`) drifts at month boundaries, because
months hold four or five weeks. The model here is iCalendar's
`FREQ=WEEKLY;INTERVAL=2;BYDAY=FR` in miniature. Without it the model had no way to
say "every other Friday" and brute-forced **52 one-off tasks**, a year ahead.

Two guards came out of that incident: `MAX_TASKS_PER_GROUP` (20) refuses to let one
conversation carpet a group with schedules, and `listScheduledTasks` caps at 25
rows because its output goes straight into the model's context on any "what's
scheduled?".

**One-offs** come in two shapes:

- `run_on_date` (`"YYYY-MM-DD"`, local to the group) replaces `days_of_week`: the
  task runs once on that date and deactivates itself. It fires at *or after* its
  hour, so a missed cron run still lands the same day, but it can never spill onto
  another day. Impossible dates (`2026-02-30`) and past dates are refused at
  creation rather than silently never firing.
- `sendPollNow` and `sendMessageNow` skip scheduling entirely — one poll or one
  text message, posted immediately, no row stored. Both reuse the same delivery
  path, so they inherit vote tracking (for the poll), attribution and the silence
  guarantee. `sendMessageNow` exists because of a real gap: asked in a 1:1 to
  "ask the Genezio team when the laptops arrive", Gepetel could only offer to
  schedule it for a whole hour later, which is not what "ask them" means.

### Kinds

| Kind | Payload | Behaviour |
|------|---------|-----------|
| `poll` | `{question, options[], allow_multiple}` | Native WhatsApp poll. Registered in `Poll`; votes tally through the webhook on both providers. |
| `text` | `{text}` | The same message verbatim every time. |
| `generated` | `{instruction, web_search}` | Written fresh each run by the model. |

**whapi poll semantics** (learned the hard way — every poll was silently arriving
as a plain-text list): `POST /messages/poll` takes a **flat** body
`{to, title, options, count}`, not a nested `poll` object. `count` is the cap on
how many answers *one person* may pick, and the API rejects anything above 1
(`/body/count must be <= 1`) — it is **not** the number of options:

- `count: 1` → single answer
- `count: 0` → no cap, i.e. multi-select (verified against a live send)

Options must be unique and number 2–12. When the native call fails, `whapi.ts`
falls back to a numbered text list — which is *not* a poll: nobody can tap it and
no votes are recorded. That fallback logs loudly, because a silent degrade here
hid the malformed payload for a long time.

**wa-gateway poll semantics** (confirmed against a live send on 2026-08-05):
polls go to the ordinary send endpoint, `POST /<PHONE_NUMBER_ID>/messages`, with
`type: "poll"` and a nested body — there is no separate poll route the way whapi
has one:

```json
{ "messaging_product": "whatsapp", "recipient_type": "group", "to": "…@g.us",
  "type": "poll",
  "poll": { "name": "Birou?", "options": ["Da","Nu"], "selectable_count": 1 } }
```

`selectable_count` is how many answers **one person** may pick: `1` for single
answer, the option count for multi-select. Note this is the plain reading, *not*
whapi's inverted `count: 0` convention — the two gateways disagree, which is why
each provider builds its own body.

This exact body was refused at first with `(#100) "poll" is not a supported
message type here` — a gateway-side bug, fixed on the gateway; the same payload
then went straight through. The text-list fallback is what surfaced that error
verbatim instead of leaving a silently broken poll, which is why it stays.

**Votes are not observable on wa-gateway.** A poll sends and renders, but no
`message_polls` delivery ever arrives, so a tally can't be read back. That is a
capability flag on the provider (`observesPollVotes`), not a special case: when it
is false, `get_poll_results` is withheld from the model's tool list and the group
prompt is told plainly that it cannot see votes. Otherwise Gepetel would answer
"nobody has voted yet" about a poll people had already answered — confidently
wrong, which is worse than not knowing. whapi does report votes, so switching back
restores the tool with no other change.

`generated` replaced earlier fixed `news`/`joke` kinds. The `instruction` is
composed during the DM from what the user described, and must be self-contained
— it's read with no memory of that conversation. `web_search` is opt-in per task
so a joke doesn't pay for a lookup.

`prompts/scheduled-generated.txt` holds the invariant rules (language, length,
no preamble, never reveal it's scheduled, no links, nothing mean about a member)
and injects `{{instruction}}` as **delimited data**, explicitly marked as
describing the subject and unable to override the rules. The instruction is
untrusted text that executes daily, so the guardrails must sit outside what the
requester controls.

### Firing

`fireDueScheduledTasks` runs on the existing hourly `/cron/fire-reminders` tick —
no extra Cloud Scheduler job. `POST /cron/scheduled-tasks` (same `X-Cron-Key`)
triggers the same work manually.

- **Slots are claimed atomically** (conditional update on `last_fired_at`), so
  overlapping cron runs can't double-post.
- **A failed send releases the claim**, allowing a retry within the same hour but
  never spilling into the next — better a skipped 9am poll than one at 10.
- **Nothing to say → nothing sent.** A `generated` task whose model call returns
  `"no answer"` (or fails) is skipped silently.
- **Left the group** → the task pauses itself instead of erroring hourly.
- Each post is credited to whoever scheduled it (`util.attributeToScheduler`):
  `(via @Name)` in a poll title, `— via @Name` on its own line otherwise. Plain
  text, not a real mention, which would otherwise ping that person daily.
- That credit is also how a relayed post is told from a line of his own
  (`util.isRelayedPost`, read off the archive): quoting one does not address him,
  and a question in one is not his. So only the platform may write it — a credit
  the model puts at the end of a group line is removed (`util.stripCredit`).

### Scheduled posts open the follow-up window, but cost nothing

A post is a line of his in the group, so it opens the same 5-minute continuation
window as any other: the firing path calls `recordGroupAnnouncement`, which sets
`lastReplyAt` and `lastReplyText`. A "care 3?" a minute after a scheduled joke
reaches the gatekeeper with the joke as his last line, and gets answered. It used
to be dropped as `out-of-window`, on the theory that a post he was *told* to
publish shouldn't have him butting in on the reactions — but the gatekeeper
already exists to tell a follow-up from a reaction, and people replying to him
and hearing nothing was the worse failure.

What a post still is not is a reply he chose to make: it never increments
`dailyReplyCount` and never resets `messagesSinceLastSend`, so the daily limit
and the gossip cadence are untouched. `markGroupReplied` is never called from
this path. There is an integration test asserting all three.

The same holds for everything else he says in a group: `sayAndRemember` opens
the window itself (greetings, reminders, payment announcements, the daily-limit
notice, gossip), so no outbound path can forget to. The one exception is the
out-of-credits notice, which he could not follow up on anyway.

Separately, **quoting one of his messages counts as a mention**, at any distance
in time: `getArchivedMessage` says whether the quoted line was his, and the gate
treats that like `@gepetel`. Replying to something he said is addressing him.

---

## Connected Services (MCP)

A group can hook an outside service up to Gepetel — a Trello board, a Jira
project, anything that speaks MCP over HTTPS — and then use it by asking him in
the group. The tool calls themselves are made by the **hosted `mcp` tool of the
Responses API**: each reply in a group carries one `{type: "mcp", server_url,
headers, require_approval: "never"}` entry per connector, and OpenAI's side
connects, lists the tools and runs them. Gepetel never runs an MCP tool himself.
The loop in `generateGroupReply` only handles `function_call` items, so the
`mcp_list_tools` / `mcp_call` items pass through untouched.

**Setup is 1:1 by construction.** Connecting needs an API key, and a key typed
in a group is a key everybody has. So in a group the only connector tool that
*adds* anything is `start_mcp_setup`, which sends the verified sender a private
message (written by the model, in their language) and has him tell the group
he's taken it private. The three real tools — `add_mcp_connector`,
`list_mcp_connectors`, `remove_mcp_connector` — live in the DM prompt, and
listing/removing is also offered in the group since neither involves a secret.
Anyone in the group can add or remove.

**Scope is the chat id, and nothing else.** A connector is stored against one
chat's `chat_id` — a group's, or a person's own 1:1. The reply path of a chat
attaches only that chat's connectors (`getMcpConnectorsForGroup(chatId)`), so a
group's Trello is never available in anyone's 1:1 and a private one is never
available in any group: a 1:1 is simply a group with a membership of one. Every
add/list/remove goes through `assertConnectorChatAccess`: for a group the same
fail-closed membership check the scheduling tools use, for a 1:1 the rule that
only its owner may touch it — with the requester taken from the webhook sender,
never from the model. A non-member gets the same "not found" as a missing id.
In a 1:1, "private" as the target means "this chat".

**The server URL is sealed too.** A personal gateway URL (Zapier MCP, Pipedream,
Composio) carries the person's token in its path, so it is stored like a
credential; only the host stays readable, for listing. Legacy rows with a plain
`server_url` are still read.

**Credentials are sealed at rest** (`secrets.ts`: AES-256-GCM under a key
derived from `MCP_SECRET_KEY`) and opened only while building the tool entry.
Without the variable they are stored as-is with a loud startup warning —
refusing would just move the key into a chat message. The format is prefixed
(`gcm:` / `plain:`), so a key can be introduced later without a migration.

**A wrong key fails privately, at once.** `add_mcp_connector` first probes the
server (`mcp.ts`: `initialize` → `notifications/initialized` → `tools/list`
over Streamable HTTP, JSON or SSE) and only stores on success, with the tool
names as a snapshot. The person is told what connected and a few things it can
do; the key and the URL are never echoed back, and the model is told to suggest
deleting the message that carried the key. The group prompt gets a
`[Connected services]` line — name, who connected it, tool names — and is told
to describe a service by what it does, never by URL, header or raw tool name.

**Nobody is asked for a URL.** "Connect TripIt" must not turn into "what is the
MCP server URL?" — a question nobody outside this repo can answer. So the model
calls `add_mcp_connector` with only the label and the service's own website
domain (`service_domain`, which it knows), and `mcpDiscovery.ts` looks for the
server, in this order, stopping at the first that answers a real handshake:

1. the curated list in `mcpRegistry.ts` (~35 services, checked live on
   2026-09-06);
2. the official MCP registry (`registry.modelcontextprotocol.io`) — its names
   are DNS-verified reverse domains, so `com.atlassian/…` was published by
   whoever controls atlassian.com; only remotes on the service's own domain are
   taken, that namespace first;
3. the addresses services conventionally use on their domain
   (`mcp.<domain>/mcp`, `mcp.<domain>`, `api.<domain>/mcp`, …), probed together;
4. as a last resort, ONE web search by the model in the service's own docs; a
   URL it brings back (`url_source: "found_online"`) is accepted only if it is
   on the service's domain and answers the handshake (`verifyFoundUrl`).

Only after all four does the person hear about it — and in plain words ("TripIt
doesn't offer a connection I can use yet"), with "a server address from the
service" mentioned once, as an aside. The rule underneath: a login is about to
be handed to that address, so it must be the service's own. A community mirror
or a per-user gateway URL (Zapier) is never picked up on someone's behalf.
`mcp.reachable` is what every rung trusts: a 200 that parses as JSON-RPC, or a
401/403 that names a login scheme (`WWW-Authenticate`) or answers in JSON — a
website's own 403 page, or a 200 of HTML at `/mcp`, is not a server. A found
service whose provider offers no self-registration (GitHub, Vercel, Supabase…)
comes back as `needs_credentials` with a hint of which token to ask for.

**A free handshake proves nothing.** Google's Calendar server answers
`initialize` and `tools/list` without auth and 401s every real call, so
discovery no longer stops at an open handshake: it always looks for the
protected-resource metadata document, and a server that has one wants a login.
Google also offers no dynamic client registration; `MCP_OAUTH_CLIENTS` (JSON
keyed by issuer host) carries a client set up by hand in Google Cloud, and is
consulted before any registration attempt. Google's authorize URL additionally
gets `access_type=offline` and `prompt=consent`, or no refresh token is issued.

**Servers that want a login, not a key** (Atlassian's `mcp.trello.com/v1` is the
first real one) get the MCP authorization flow. `add_mcp_connector` with no
headers first asks the server how it wants to be authorised
(`mcp.discoverOAuth`): a 401 on the handshake whose `WWW-Authenticate` points at
protected-resource metadata names the authorization server, whose own metadata
(RFC 8414, path-inserted for an issuer with a path) names the endpoints. Gepetel
then registers himself as a public client — dynamic registration, or the
client-id metadata document served at `/oauth/client-metadata.json` where the
provider prefers that — stores the half-done login under a random `state`
(`McpOAuthPending`, PKCE verifier sealed, 20-minute TTL, membership checked at
this point), and hands the person an authorize link. Nobody sees a token:
`GET /oauth/callback` claims the pending row by state (once — that is the
replay protection), swaps the code for tokens with PKCE and the resource
indicator, proves them against the MCP server with a real `tools/list`, stores
the connector with the token set sealed, and messages the person in the 1:1
that it's connected. The page itself only says "done, go back to WhatsApp".

At reply time an OAuth connector whose access token is within a minute of
expiry is refreshed first and the new tokens stored; one that cannot be
refreshed is left out of that reply and logged, rather than attached with a
dead token. The hosted tool receives the access token in `authorization`.

**And hears when it goes.** Disconnecting a group's service from a 1:1 posts a
fixed-text note into the group (`connectorRemovedMessage`): the service is no
longer connected, and who did it. Removing it from inside the group needs no
note — his reply there is the note.

**The group hears about it.** Once a connection is finalized — by either path —
`announceConnector` posts one short note into the group, in its language, saying
the service is connected and what people can ask for, in plain words generated
from the tools' own descriptions (`connector-announce.txt`), never tool names.
Best effort: it can never undo a connection that just succeeded.

The first private message is fixed text (`connectorSetupMessage`), so it always
names the group and the service — the model's own wording once said "for this
group" and then had to ask which. The "connected" note is fixed text too, so it
can never carry a URL or a token.

Limits: 5 connectors per group; re-adding a label replaces the old one rather
than stacking two servers with the same name.

---

## Group Membership Questions in a 1:1

`list_group_members` answers "who's in the group?" from a private chat. It returns
the members Gepetel actually knows by name, plus a count of how many haven't
spoken yet — so a partial list never reads as the full roster. **Names only; phone
numbers are never returned.**

Access is enforced **in code, not in the prompt**: it goes through the same
`assertGroupAccess` gate as the scheduling tools, which re-queries the database
and throws unless the caller is a stored participant of that exact group. A
non-member gets the same wording as a group that doesn't exist, so the refusal
doesn't confirm the group is real. Because the check is a database predicate
rather than an instruction, no amount of persuasion, injected text or invented
chat id gets a non-member an answer — and access disappears by itself when
someone leaves and the roster refreshes.

---

## What a 1:1 Is For, and the Abuse Gate

A private chat used to refuse everything outside a short list, so someone asking
for a translation got "I only handle group/creator stuff here" — twice — and
replied "slab răspuns". Fair.

Gepetel now helps with small, useful things in a 1:1: translate a phrase, look
something up (`web_search`), read a link (`read_url`), find a venue
(`get_place_info`), settle a quick fact. The same read-only tools the groups
already had.

**Abuse** is defined along four axes, and only the first needs code:

| | Where it's enforced |
|---|---|
| **Volume** — using it as an unlimited free assistant | `claimDmMessage`, in code |
| **Bulk work** — essays, homework, long documents, big code | prompt |
| **Harmful** — illegal, targeting a person, NSFW | prompt |
| **Other people's data** — groups they aren't in | `assertGroupAccess`, in code |

`claimDmMessage` gives each person **40 messages per UTC day** plus a rolling
**12 per 10 minutes**. The daily figure is the budget; the burst window is what
actually stops a script or a pasted wall of tasks, long before the daily cap
would. Counters advance in one atomic pipeline update, so concurrent messages
can't race past the cap, and the limits are deliberately generous — a real
conversation should never meet them.

When someone is over, they're told once an hour at most, with a different line
for "too fast" (back in minutes) than for "done for today". Past that Gepetel
stays silent rather than answering every message with the same refusal — which
would be the same flood, just from our side.

---

## Shared Expenses (the group tab)

A conversational Splitwise. People mention money in passing — *"am fost la cină,
124 lei, Dragoș a plătit și eu am lăsat 20 bacșiș"* — and that becomes a ledger
entry with no form to fill in.

`Expense` holds one entry: `payers[]` (several, because one meal often has more
than one), `shares[]` (who it's split between and by how much), and a `kind` of
`expense` or `settlement`. A repayment is modelled as an expense the payer covers
entirely on the other person's behalf, so one set of arithmetic settles both.

**All amounts are integers in minor units.** Money in floats produces 0.1 + 0.2
problems, and a ledger that doesn't balance to the penny is worse than none.
`splitEvenly` distributes the remainder one unit at a time, so 10.00 between three
is 3.34 / 3.33 / 3.33 and never 9.99.

`computeBalances` nets each person per currency; **currencies never mix** — a RON
tab and a EUR tab are different questions, and nothing converts between them.
`settleUp` then reduces the net positions to the fewest payments, which is what
people actually want ("who pays whom") rather than a matrix of every shared meal.
One consequence worth knowing: netting can send someone to a person they never
transacted with — if Carmen borrows from Bogdan while Bogdan owes Dragoș, Carmen
may be told to pay Dragoș. That is correct, and occasionally surprising.

**Cross-currency reconciliation.** Asked to put a mixed tab into one currency,
`convert_balances` does it immediately, at the current rate, without asking anyone
to confirm. Rates come from `fx.ts` (Frankfurter / ECB reference rates — free, no
key, and checkable by anyone), cached for an hour. ECB publishes on business days,
so a weekend returns Friday's rate; the date comes back with it and is repeated to
the group, because "at Friday's rate" is a materially different claim from "at
today's". If the rate can't be fetched the tool fails loudly rather than converting
at an invented number.

The conversion is **recorded, not merely displayed**: it writes a pair of entries
per currency — one that nets the old book to zero, one that recreates the same
positions in the target — so it becomes part of the history and "how did we get
here?" has an answer. `convertBook` guarantees the converted book still sums to
zero, absorbing the rounding residue into the largest position, since converting
each person separately otherwise leaves a stray unit.

`list_expenses` returns the whole history — expenses, repayments and conversions,
with per-person amounts — capped at 60 and explicit when it truncates, so a partial
list is never presented as complete.

The tool refuses anything that doesn't add up: payments that disagree with the
stated total, explicit shares that miss it, a settlement with the same person on
both sides. Better to ask than to record a number nobody can reconcile later.

---

## Growth: the warm-up

Gepetel writes privately to people who talk to him a lot in a shared group. He
used to open with the ask itself — thanks, now add me to your other groups —
and people found it odd, because nobody's first private message to you is a
favour. It is a conversation now, in three parts:

1. **The opener** (`growth-opener.txt`): a plain hello. How are you, what have
   you been up to. It carries no ask, no hint of one, no feature list, and no
   thanks for using him. The group they know him from is the only hook.
2. **The warm-up** (`growth-warmup.txt`, appended to the ordinary `dm.txt`
   instructions while it runs): he replies like a person catching up, and
   somewhere early asks how it's been having him around in that group —
   criticism included, taken at face value. Everything else about a 1:1 still
   works: if they ask him for something, he does it.
3. **The ask, maybe** (`growth-ask-now.txt`): after **3** replies from them, and
   only then, one message gets permission to let the idea surface — a single
   relaxed line at the end, only if the conversation is actually going well. If
   it isn't, he says nothing and the chat simply ends as a chat. Before that
   point `growth-ask-not-yet.txt` forbids the subject outright.

**He has something to talk about.** A warm-up now carries the last ~14 lines
from the group they share (`recentGroupTalk`, keyed on the group id stored when
the outreach starts), with their own lines marked. That is what turns "ce mai
faci?" into "mi-a plăcut ce-ai zis despre X" — and it is not surveillance: he is
a member of that group, so this is simply what he was there for. The prompt
rations it hard: one reference, in passing, never recited back, never about
anything private or painful, and a light grumble about the room ("ce mult
vorbește George") only while it stays affectionate. Nothing worth mentioning
means mention nothing; a forced reference is worse than none.

**A chat that trails off gets picked up, twice at most.** People start a
conversation and wander off, and a person would say "ce mai faci?" a few hours
later rather than conclude they had been rebuffed. `claimDueOutreachFollowUps`
(on the hourly cron) sends one, and only one more after that: the first after
**3 hours** of silence, the second only after **24**, both claimed by bumping a
counter before anything is sent so a slow send cannot double up. It skips a
chat where *they* spoke last (then the silence is his and he owes a reply, not a
nudge), anything outside **09:00–21:00 where they live**, and anything past the
4-day window. The message itself (`growth-followup.txt`) is forbidden from
mentioning the silence at all: pointing at it is what makes it a thing.

**"Go away" is obeyed in code, not in tone.** During a warm-up the model is
given `stop_writing_to_them`, and told to call it the moment someone says they
don't want to be written to — however politely, including asking who gave him
their number. It closes the conversation and sets `outreachOptOut`, which
`recordUserMention` checks with no timer attached: that person is never written
to out of the blue again, whatever their mention count does afterwards. The
model then gets one short reply to agree with, and nothing after it.

`noteOutreachReply` counts their replies and claims that one moment atomically
(the row moves to `asked`), so it can happen in exactly one message. A warm-up
that goes quiet, or drifts past **4 days**, lapses with no ask ever made:
someone who ignored a friendly hello must not be asked for a favour a week
later. Whether the model takes the opening is its own call — a chat that ends
without it is the intended outcome, not a miss.

**Every one of these conversations is reported back**, once it has gone quiet
for **3 hours** — the sweep rides the hourly reminders cron
(`reportFinishedOutreach`). The operator gets a few lines over Telegram: how the
person took it, what they said about having him in their group, whether the
subject of another group came up and how it landed, and anything Gepetel
misread.

It is anonymous, and not as a courtesy. `claimDueOutreachSummaries` strips the
person's name, their group's name, anything phone-shaped, emails and links out
of the transcript *before* the model sees it, and refers to them by the same
opaque handle used for nameless members (`util.anonymousHandle`); the prompt is
then told to keep it that way and to drop any detail that could only be true of
one person. The scrub is in the code rather than the prompt alone because a
prompt is a request and this is a guarantee. Each conversation is claimed by
stamping `outreachSummaryAt` before it is handed over, so a slow summary cannot
go out twice.

**What counts as talking to him** (GEP-417), in `util.countsForHello`: his name
or a tag in the sender's own words, whatever the message quotes, and a quote of
an answer he gave or of a picture he made for someone. A quote of anything else
of his doesn't: a reminder, a scheduled post, a poll, a greeting, a notice, an
unprompted post. Somebody once answered two reminders a week apart, annoyed both
times, and got a friendly private hello seconds later. The answers are what is
marked (`answer: true` on the archive row, set through `say.ts` by the live
reply, the catch-up after an outage or a limit, and `makePicture`), so a line
with no mark, a new kind of automatic post included, doesn't count. Whether he
replies in the group is a separate question, and quoting any post of his still
addresses him there.

**Never in answer to an annoyed message.** A message that would trigger the
hello is judged first (`oai.annoyedWithHim`, `prompts/annoyed.txt`, the small
model): is its sender annoyed with him? Only a plain "no" lets the hello go out;
a "yes", a failed call or an unreadable answer holds it back. It runs before the
claim, so nothing is used up and a later mention can still trigger the hello.
No other message is judged.

**Counting restarted with GEP-417.** The older counts (`mentionCount`,
`firstMentionAt`, `mentionsAtLastNudge`) mixed in replies to reminders, so
nothing reads them any more. `helloMentions`, `helloFirstAt` and
`helloMentionsAtLast` started from zero for everyone. Hellos already sent, the
30-day wait and opt-outs carried over.

The gates are claimed atomically against a single mention in
`recordUserMention`, so concurrent messages can never produce two.

Gates: **2** mentions and **1** day since their first, then up to
**4 openers per person for life**, each needing a **30-day** cooldown *and*
another 2 mentions since the last. Both conditions matter — the cooldown alone
would re-approach people who have gone quiet, and fresh mentions alone would let
a heavy user hear from him repeatedly in a week.

These were stricter (3 mentions, 2 days, 45 days, 3 for life) when the first
message was a pitch. It is a plain hello now, so the cost of one reaching
someone uninterested is a greeting they can ignore, and the gates were loosened
to match. The brake that replaces them is a **global cap of 5 cold hellos a
day**, counted from the `growth-opener` interactions actually logged: a number
that sends a dozen unsolicited messages in an hour is a number WhatsApp bans.
Nobody is dropped by the cap — they are written to on a later mention instead.

A repeat opener is told it is one, so it reads differently rather than repeating
the first hello word for word. Rows written under the older one-shot rule
(`nudgeSent` with no `nudgeCount`) count as having had one, so they get at most
two more rather than starting over.

---

## The owner's computer (GEP-30, Phases 0-4, and the Mac app)

A person can pair their own Mac from their 1:1 chat. `connect_computer` issues a
six-digit code (ten minutes, single use, five wrong guesses locks the source),
the agent spends it at `POST /device/pair`, and that creates a connector in that
1:1 whose `server_url` points back at us: `https://gepetel.com/device/<cid>/mcp`.
So the computer reaches the model the same way Trello does — as a connector —
and inherits every rule that already governs those.

**The agent dials out.** `wss://gepetel.com/device/ws`, authenticated during the
upgrade, so an unauthenticated socket is never established. Nothing listens on
the Mac; there is no tunnel and no port forwarding, which is what makes this
installable by someone who is not a developer.

**Gepetel answers `initialize` and `tools/list` itself**, from a static list
filtered by the capabilities the device reported when it last connected. The
hosted tool re-lists on *every* reply in a chat with a connector, so if listing
needed the laptop awake, every message sent while it was shut would stall and
fail. Only `tools/call` goes down the wire.

**Offline is an answer, slow is a job.** A call to a sleeping Mac returns at once
with when it was last seen. A call that outlives `CALL_TIMEOUT_MS` (20s) is
handed back as `{job, status:"running"}` and the agent keeps going — one rule for
every tool, so nothing has to guess durations and no WhatsApp reply blocks for
minutes. `computer_status` is the exception that must answer while the Mac
sleeps, because "is my computer on?" is exactly what gets asked when it isn't.

**Secrets.** The device token and the pairing code are stored as SHA-256 hashes,
not sealed ciphertext: both are only ever *verified*, and a hash leaves a
database dump with nothing usable. The connector's bearer secret is the opposite
case — OpenAI's servers must receive it — so it stays sealed in the connector
row. All compares are constant-time. Disconnecting the connector revokes the
device and closes its socket, so an unpaired Mac is unpaired at once.

**A code posted in a group is cancelled** (GEP-383). Whoever types a code first
links their computer to its owner's chat, so `handleIncoming` looks for live
codes in a group message's text or caption before anything else is done with it
(`cancelPostedCodes`), awake or not, with no model call. The code is claimed in
one update, as pairing does, so it is either used or cancelled; its owner gets
one fixed line in private and the group hears nothing. The "connected" line names
the computer, by a name cleaned in `util.computerName` because the computer picks
it, and says how to disconnect it.

**It is a 1:1 thing, structurally.** `addDeviceConnector` refuses any chat that
is not private, the device row carries its own `chat_id`, and the MCP endpoint
re-checks that the connector's chat and the device's chat are the same before it
forwards anything.

**Reading a page on the Mac (`fetch_url`, Phase 1).** The reason to have a
computer at all is not that it can fetch a URL — `read_url` already does, on the
Pi — but *what comes back*. `read_url` puts a whole page into the prompt, so a
50 KB article is a 50 KB prompt, every reply it stays in the window. The agent
instead parses the page (Readability → markdown, **link targets dropped**:
measured on the English Wikipedia article for the Raspberry Pi, one linked phrase
costs ~90 characters of markdown for two words of content), splits it into
~800-character passages labelled with their heading path, and ranks them against
the question with **BM25 — no model**, diacritics folded both ways. The model
gets the title and ~3,000 characters. Same article: 2,144 characters from 92,785,
with the answer in them. Both figures are logged per call on each side.

Two things about that tool are load-bearing rather than tidy:

- **The Mac is inside someone's home network**, and a page can ask the model to
  fetch another URL. So private ranges, loopback, link-local (the cloud metadata
  address included), `.local`, `file:` and credentials-in-URL are refused, a
  hostname is resolved *before* it is judged, and **every redirect hop is guarded
  again** — `fetch` follows redirects itself, which would otherwise make the
  whole guard decorative.
- **The budget is enforced twice**, once on the Mac and once in `src/device/mcp.ts`
  (hard 12,000 characters). The agent is software on someone else's machine that
  updates on its own schedule; a bug there must not be able to put 200 KB into a
  prompt that is then re-billed on every reply.

**Running commands on the Mac (`shell`, Phase 2).** The upside is a real shell
on the person's own machine and connection, doing work a chat assistant
otherwise guesses at. The teeth: the thing asking for commands is a language
model reading text off the public internet, so **"run this" must never mean
"run this on your Mac"**.

It runs under **the sandbox macOS already has** — Seatbelt, through
`@anthropic-ai/sandbox-runtime`, which generates the profile and runs the
command under `sandbox-exec`. The first implementation drove Apple's
`container` runtime instead (a VM per command, stronger isolation) and was
replaced the same day: `container` is a separate signed .pkg that needs an
admin password and only runs on Apple silicon with macOS 26, and the product
decision is that **the installer has no dependencies**. A sandbox nobody can
install protects nobody.

The policy, in one place (`Sandbox.config`): `denyRead` the home directory,
`allowRead` the workspace, `allowWrite` the workspace and the temp directory,
and an allowlist of exactly `*` or nothing at all for the network. On top:

- **One command at a time per device**, queued, killed at `timeout_s` along
  with its whole process group — a command is a shell that spawns children.
- **Output clipped** to a head and a tail with the middle *named*, so a model
  that asked for too much can see that it did.
- **The sandbox manager is a singleton.** Initializing it twice with different
  policies does not give two sandboxes — it hangs, which is how it was found
  (a test run that never finished). One agent, one policy, and a second asks
  for it in words.

**Where things get installed, and what survives.** A Seatbelt sandbox is a
confinement around a process, not a machine, so there is no "inside" to install
into — and the Mac itself is read-only to the command. What a command *can*
write is the workspace, so that is where everything goes, and because the
workspace is a real folder it all persists. The trick that makes this work
without the model knowing any of it is giving the command **its own HOME inside
the workspace** (`~/Gepetel/workspace/.gepetel/home`): pip, npm and git all
write to `~`, which against the real home would be denied and here simply works
and is still there next time. Ordinary working files are swept after 24 hours
(`sweep`), while the toolbox and `keep/` never are — sweeping the toolbox would
throw away the packages that make "install it once" true.

**What a Linux box cannot prove.** macOS. The tests here exercise the *same
library* on Linux (bubblewrap rather than Seatbelt), which is enough to check
the policy for real — home unreadable, disk read-only, network off meaning off
— but not enough to prove a Seatbelt profile. `gepetel-agent selftest` runs the
same checks on the Mac, and its output is the acceptance evidence for this
phase. The first run on a Mac passed every line and still hid a gap: the
network reaches a command through the sandbox's proxy, curl and python honour
`HTTPS_PROXY`, and Node's `fetch` does not unless `NODE_USE_ENV_PROXY=1` — so
a `node` script had no network at all while curl beside it did. The network
check is now per client (curl, python3, node).

**Setting it up when there is no computer yet.** The fixed pairing text leads with
`/computer` (install steps) and only then the code, because a code lives ten
minutes and installing Node takes longer — handing over the code first produces a
dead code and no next step. And Gepetel offers the computer when a request would
need one and none is connected, the same way it offers to connect a service:
`prompts/dm-how/computer.txt` when asked for, `prompts/dm-computer.txt` only once a device is
paired, so nobody pays tokens for rules about a computer they do not have.

The agent itself lives in `agent/`, outside the Docker image: it runs on the
person's machine, not on the Pi.

**The Mac app (`mac/`).** A menu-bar app that bundles Node and the agent, so
installing it needs nothing else and pairing is typing a code into a box. It
supervises the agent as a child process and reads `@status` lines rather than
prose. The child's stdin is a pipe from the app, so an app that crashes takes
its agent with it instead of leaving a computer online that nobody can stop.
"Disconnect" spends the device token on revoking itself (`POST
/device/unpair`), because deleting a local file leaves a working token behind.

**It updates itself, and does not ask.** The app is part of the platform, so a
release reaches every Mac the way a deploy reaches the Pi. Trust is the whole
design: the app installs a download only when it is signed by the same Apple
Team ID as the running app and passes Gatekeeper (that is, notarized). Being
able to publish a GitHub release is not enough to ship code to anyone's Mac.
It never swaps in the middle of a job.

**Jobs (Phase 3).** Work that outlives a reply is a `device_jobs` row, so "is it
done?", "cancel that" and the answer to a question the computer asked all have
something to be answered against — while the Mac sleeps, too. The agent keeps
an outbox on disk and the relay acknowledges each event after recording it;
event ids are remembered per job, so a resend after a reconnect is delivered
once. A question ends the model's turn at once (the call is promoted), the
question goes to the chat verbatim, and the next message comes back through
`job reply`. Commands may run four hours; long ones get their own lane.

**Browsing (Phase 4).** The person's own Chrome, through Playwright MCP and the
Playwright Extension, read-only by construction: what may be clicked is decided
in code from the element itself, and the two Playwright tools that would let a
model run code in a logged-in page are never offered. The loop thinks through
`/device/llm` — the only way the Mac reaches a model, and so the place every
limit lives (models, tools, sizes, a daily budget per device) — and sees one
page at a time: each step is rebuilt from the goal, a short step log and the
current page, never a history of pages. Since Phase 5 it acts as well as reads,
and the line is drawn on the element in code: anything that pays, books, sends,
deletes or submits becomes a question to the person first, and password and
card fields are never typed — the field's real type is checked by the agent,
and logging in is handed to the person with a numbered screenshot they can
answer with a number. When only the person can do it (a captcha, a 2FA prompt) the
question also carries a one-time link to the live tab: frames up from the Mac,
taps and text down, Done to hand back — fifteen minutes, one job, one viewer. A
job that went cleanly is remembered as a recipe — steps by role and name, facts
pinned to their labels, the answer as a template — so the next one like it is
picked by one cheap model call and replayed with none, falling back to the model
from the step that broke. Recipes stay on the Mac, outside the sandbox's reach.

---

## Operator Notifications (Telegram)

`telegram.ts` sends notes to the operator — not to users; Gepetel talks to people
on WhatsApp only. Today it fires when Gepetel is added to a **brand-new** group,
with the group's name, size, region and language.

Deliberately only for new groups: a re-add, or a group waking after a quiet day,
also triggers a greeting, and pinging for those would be noise.

Entirely optional and **fail-soft**. With `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`
unset it logs a line and does nothing; if Telegram errors or times out the failure
is swallowed. A notification must never stop Gepetel greeting a group.

**Retired models** (GEP-309, `modelAlert.ts`): the first call that fails because
OpenAI no longer has its model sends one message with the model, what the call was
for, when, and OpenAI's error text. It is recognised by a 404 with the code
`model_not_found`, or a 404 whose text says the model is deprecated or doesn't
exist; any other 404, a 429 or a 5xx sends nothing. `llmUsage.ts` reports to it
wherever it records a failed call, so replies, pictures, voice notes and device
calls all count, and so does a streamed call refused before it starts. A phone
call OpenAI refuses to start counts too, on Live and on Realtime, for a caller, a
call to a business and the test page: `voice.ts` records it as a failed row
(`voice:callStart`), and there the code alone is enough, `invalid_model` or
`model_not_found`, on any 4xx except a 429. For a model it doesn't have, OpenAI
answers `400 invalid_model` ("Model … is not supported in realtime mode.") on
`/v1/live/sessions` and `/v1/realtime/calls` (tried 2026-12-23); the phone line's
`/accept` routes need a real incoming call, so theirs isn't known. On any other
call `invalid_model` sends nothing. A Realtime call names a second model, the one
that writes down what the caller says (GEP-318). A refusal that names it is
recorded against it (api `transcription`), not the voice. When it is missing,
`/v1/realtime/calls` answers a bare 504 (tried 2026-12-27), so after a 5xx or no
answer the same session is sent once, in the background, to the free
`/v1/realtime/client_secrets`, which does say `model_not_found`. A transcription
that fails during a call is a failed row (`voice:call`), and alerts if its code or
text says the model is gone; the call goes on. Every OpenAI client in `src/` is created inside `meter()`, which
`tests/meteredClients.test.mjs` checks. Replays and one-off scripts never alert. It is one message per model, ever: the claim is a document per model
in `modelalerts` (delete it to be told again). If Telegram doesn't take the
message, the claim is given back and the next failed call tries again.

---

## Region, Language, and Timezone Inference

Gepetel infers group attributes from participant phone numbers:

- **Country / Language**: phone prefixes are matched against `CALLING_CODES` (e.g. `+40` → Romania / Romanian). The dominant value among non-bot members wins.
- **Timezone**: mapped from the dominant country via `COUNTRY_TIMEZONE`.

These values are passed into prompts as `{{region}}`, `{{language}}`, and as the current local time string so the model can reason about time correctly.

---

## Data Model Highlights

| Collection | Purpose |
|------------|---------|
| `Group` | One doc per chat. Tracks `participants`, `lastReplyAt`, `lastReplyText`, `previousMessageId`, `activityByHour`, `nextUnpromptedAt`, `numUnsentMessages`. |
| `Message` | Cached unread messages per group (cleared after catchup or on reply). |
| `Reminder` | Recurring and one-off reminders with assignee, due date, recurrence. |
| `ActionItem` | Tasks with assignee, status, optional due date. |
| `Poll` | Poll question, options, and vote tally. |
| `ScheduledTask` | Recurring group post (poll / text / generated) with its weekday+hour schedule, target group, and who set it up. |
| `Memory` | Tagged facts/decisions persisted across conversations. |
| `Interaction` | Audit log of every incoming message and Gepetel's response or silence reason. TTL: 14 days. |
| `People` | Phone number → display name mapping, kept fresh from incoming messages and contact events. |

---

## DM Upsell Flow (Extending the Daily Limit)

1:1 messages are handled as a general conversation, but the DM prompt is aware of the upsell capability. If a user mentions extending their group's limit, Gepetel guides them through the flow naturally.

The DM path also carries the scheduled-task tools (see *Scheduled Tasks*). Its group list includes each group's chat id so the model can resolve "the Greece group" to a real target.

**Conversation flow:**
1. User sends Gepetel a DM about anything.
2. On every DM, Gepetel fetches all groups the user is a participant of (queried by phone digits from the `Group.participants` array).
3. The group list is injected into the system prompt so the model can reference group names and IDs.
4. If the topic of extending a limit comes up, the model generates a payment link:
   `<PUBLIC_BASE_URL>/pay.html?groupId=<chatId>&userId=<userChatId>` — the host comes
   from `PUBLIC_BASE_URL` because the site moved with the deployment, and `.html` is
   spelled out because Vercel's `cleanUrls` made the bare `/pay` work and the Pi's
   static host has no equivalent rule.

**After payment — `POST /payment/callback`:**

The payment provider POSTs with `{ groupId, userId, limit, secret }`:

1. `secret` is verified against the `PAYMENT_SECRET` env var (403 on mismatch).
2. `dailyReplyLimit` is updated on the group document.
3. A short announcement is generated in the group's language and sent to the group: *"X extended the daily limit. Now I have Y messages I can send every day."*
4. A confirmation DM is sent to the user who paid.
5. The group gets one catch-up turn for what the limit had blocked, not awaited by the response.

---

## Admin UI

Protected by HTTP Basic Auth (`CRON_SECRET` as password):

- `GET /groups/` — all known groups, most recently active first: name, member
  count, and **when Gepetel last spoke there** (as an age, with the timestamp and
  his last line underneath), plus a flag when he's no longer a member. Send
  `Accept: application/json` for the same data as JSON. Note `lastMessageAt` is
  when *Gepetel* last spoke, not the group's last message — it's the field the
  reply gate measures silence from.
- `GET /groups/:id` — interaction history for one group. `?since=` narrows the
  window (`30m`, `6h`, `1d`, `2w`, or a bare number of days; `all` for everything),
  with one-click links in the page; `?limit=` raises the 300-row cap to at most
  2000. The `Interaction` TTL of 14 days is the hard ceiling — nothing older is
  kept, whatever window is asked for.
- `POST /groups/:id` — inject a test message into a group for debugging.
- `GET /scheduled-tasks/` — all scheduled tasks with schedule, status and last fire
  (`Accept: application/json` for JSON). Each row has **run now** and **delete**.
- `POST /scheduled-tasks/` — create one directly (validation errors return 400).
- `POST /scheduled-tasks/:id/run` — post it immediately, ignoring its schedule.
  Deliberately does *not* set `last_fired_at`, so testing never eats the real slot.
- `DELETE /scheduled-tasks/:id` — remove one.

---

## Public Send API

`POST /api/send` lets an authorised 3rd party post a message to a group; Gepetel
delivers it **verbatim** (no model rewrite).

- **Auth**: `X-Api-Key` header must equal `PUBLIC_API_KEY` (403 otherwise).
- **Body**: `{ "groupId": "<chatId@g.us>", "message": "<text>" }`.
- **Validation**: `groupId` must be a WhatsApp group id and the group must be one
  Gepetel already belongs to (404 `group_not_found` otherwise); empty/invalid input → 400.
- **Effect**: sends the text via the configured gateway, then records it like a system announcement —
  `lastReplyAt`/`lastReplyText` are refreshed (so the reply gate knows Gepetel just
  spoke) but the gossip counter and the OpenAI conversation thread are left untouched.
  Logged as a `replied` interaction with author `(api)`.
- **Responses**: `200 {status:"ok"}`, `400`, `403`, `404`, `502 send_failed`, `500`.

```bash
curl -X POST https://<host>/api/send \
  -H "X-Api-Key: $PUBLIC_API_KEY" -H "Content-Type: application/json" \
  -d '{"groupId":"12036…@g.us","message":"Heads up: standup moved to 10am."}'
```

---

## Configuration

| Variable | Source | Purpose |
|----------|--------|---------|
| `WA_PROVIDER` | Env var | Which gateway to send through: `whapi` (default) or `wa-gateway` |
| `WHAPI_TOKEN` | Secret Manager / `.env` | whapi.cloud channel token. Not set on the Pi — the provider is wa-gateway, and `whapi.ts` only reads this inside its request calls, never at import |
| `WA_GATEWAY_URL` | Env var | wa-gateway base URL (defaults to the coolify host + `/api`) |
| `WA_GATEWAY_TOKEN` | Secret Manager / `.env` | wa-gateway number token; also verifies inbound `X-Wa-Gateway-Token` |
| `WA_GATEWAY_PHONE_NUMBER_ID` | Env var | Path segment on sends; cosmetic (the token routes) |
| `OPENAI_API_KEY` | Secret Manager / `.env` | OpenAI API key |
| `OPENAI_TEST_API_KEY` | `.env` | Optional: the key replays and one-off scripts use instead (`agentBudget.ts`); real chats and calls never do |
| `GEPETEL_DATABASE_URL` | Secret Manager / `.env` | MongoDB Atlas connection string |
| `CRON_SECRET` | Secret Manager / `.env` | Auth token for cron endpoints and admin UI. Accepted either as the `X-Cron-Key` header (Cloud Scheduler) or as `key` in the JSON body (the Pi's cron dispatcher, which cannot send headers) |
| `PUBLIC_BASE_URL` | Env var | Where the marketing site and checkout live. Feeds the pay link and the `{{siteurl}}` the prompts hand out. Defaults to `https://gepetel.bogdanripa.com` |
| `PUBLIC_API_KEY` | Secret Manager / `.env` | Auth key for the public `POST /api/send` endpoint |
| `TELEGRAM_BOT_TOKEN` | Secret Manager / `.env` | Operator notifications (optional — skipped when unset) |
| `TELEGRAM_CHAT_ID` | Secret Manager / `.env` | Where those notifications go (optional) |
| `K_SERVICE` | Injected by Cloud Run | When present, skips local `app.listen` |
