// A group's sheet looked at by the owner before the group sees it. Run where
// the database and the Google login are (the production container):
//
//   node dist/sheetReview.js hold <group id>            nothing about sheets works from that chat
//   node dist/sheetReview.js run <group id> <tool>      one of the sheet tools, its arguments as JSON on
//                                                       stdin; prints what it answers. Works under a hold.
//   node dist/sheetReview.js release <group id>         the group has its sheet, link and all
//
// Nothing here writes to a chat.
import mongoose from "mongoose";
import "./mongo.js";
import * as sheets from "./groupSheets.js";
import account from "./googleAccount.js";

async function main(): Promise<void> {
    const [what, chat = "", tool = ""] = process.argv.slice(2);
    if (!/^\d+(-\d+)?@g\.us$/.test(chat)) throw new Error("a group id is needed (…@g.us)");
    await mongoose.connection.asPromise();
    if (what === "hold" || what === "release") {
        await sheets.hold(chat, what === "hold");
        console.log(JSON.stringify({ held: await sheets.store.held(chat), signed_in: await account.ready() }));
        return;
    }
    if (what !== "run" || !sheets.NAMES.includes(tool)) throw new Error(`hold, release, or run with one of: ${sheets.NAMES.join(", ")}`);
    let text = "";
    for await (const part of process.stdin) text += part;
    const args = JSON.parse(text || "{}"), state = sheets.newState(), deps = { ...sheets.live, review: true };
    // One command is one turn: what is there now is what the change is made over.
    if (tool === "update_sheet") await sheets.run(chat, "read_sheet", { sheet: args.sheet }, state, deps);
    console.log(JSON.stringify(await sheets.run(chat, tool, args, state, deps), null, 1));
}
main().then(() => process.exit(0), e => { console.error(e?.message || e); process.exit(1); });
