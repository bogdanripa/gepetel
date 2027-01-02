# Replays

Moments that went wrong in a real chat (or that must keep going right), with
every name, number and detail changed, and what should happen in each. They
are run against the live model — see `src/replay.ts`:

    node dist/replay.js                       # every case, on the models in use
    node dist/replay.js --model gpt-5.6-luna  # replies on another model, to compare
    node dist/replay.js --only "family" --runs 3

Kind `gossip` is the unprompted post (`prompts/gossip.txt`): each `history`
line carries a third field, how many minutes ago it was said, and the
transcript is built with the cron's own gap markers (`util.gossipConversation`).
`group` gives the name, members and timezone; `gossip` the region, language,
remembered `topics` and the `links` as the link reader returns them. It runs on
`MODELS.unprompted()` with `web_search`, and `silent` means "no answer".

    node dist/replay.js --only gossip --runs 3

Kind `sheet-pass` is the quiet pass over a sheet kept up to date
(`prompts/sheet-pass.txt`): `sheet` is the sheet before it (`rows` with the
header first, `open` when people can edit it), `history` the new messages.
A line from "Gepetel" in it goes in as context, without a number, as in production.
`expect.sheet` is the whole sheet after it, header included, each cell a
pattern for the whole cell, rows in any order.
In a `group` case `expect.sheet` is judged the same way: the sheet starts as
`toolResults.read_sheet` answers it, and his `update_sheet` calls are applied.

A case that expects particular dates needs a fixed clock, or it goes stale:
`group.now` for a group, `person.now` for a 1:1 (ISO, UTC). `expect.lists` is
the exact content of a list argument, `expect.argsNot` what no call may carry.

`toolResults.search_memory` may hold `whole`: the answers to a call with an `id`,
by id. A call without an id gets the rest of it, any other id "not found".

With `web: true` a case has web search, as every real reply does, and each search
counts as a call to `web_search`: `notCalls` can forbid it.

`public_holidays` is answered by the real lookup, on the case's clock. A
`toolResults` entry of `"from the call"` for `create_scheduled_task` builds the
answer from the arguments he passed, as production does. A pattern with `\\?` in
it reads the reply without its links.

Replays share a $2-a-day budget with every other agent run, and the whole file
is estimated at more than that: see *Costs* in `CLAUDE.md`. Use `--only`.

Nothing is sent and nothing is stored but what each call cost. Run them before changing a prompt or a
model. When something goes wrong in a chat, the fix comes with a case here.

Never paste a real conversation: change the names, the numbers and anything
that could point at a person, and keep only the shape of what happened.
