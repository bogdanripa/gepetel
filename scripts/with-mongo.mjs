#!/usr/bin/env node
// Runs a command with TEST_DATABASE_URL pointing at a throwaway mongod that
// lives exactly as long as the command does (GEP-181).
//
//   node scripts/with-mongo.mjs                  the DB suites (DB_SUITES below) — what `npm run test:db` runs
//   node scripts/with-mongo.mjs <command …>      any command, e.g. node --test tests/goalsDb.test.mjs
//
// If TEST_DATABASE_URL is already set it wins and no mongod is started; the
// guard in the test files (tests/helpers/testDb.mjs) still refuses anything
// that is not a throwaway.
//
// The command runs under ASYNC spawn, and that is load-bearing: mongod is a
// child of THIS process and talks to it over a pipe. spawnSync blocks this
// event loop, the pipe fills, mongod stalls, and every test times out as
// "cancelled" — measured, not guessed (spec GEP-181, Design). So nothing here
// may block, and scripts/test-changed.mjs (which does use spawnSync) calls
// this script rather than holding a mongod itself.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Explicit, not a glob: a suite joins once it is green against a fresh mongod,
// so a red one cannot turn every run red. A new *Db suite is added here by
// its author.
export const DB_SUITES = [
    "tests/mongo.test.mjs",
    "tests/agentBudgetDb.test.mjs",
    "tests/appleStoreDb.test.mjs",
    "tests/botPresentDb.test.mjs",
    "tests/sentLogDb.test.mjs",
    "tests/capabilityNudgeDb.test.mjs",
    "tests/goalsDb.test.mjs",
    "tests/groupCatchUpDb.test.mjs",
    "tests/groupCreditDb.test.mjs",
    "tests/groupLocationDb.test.mjs",
    "tests/groupNameDb.test.mjs",
    "tests/houseRulesDb.test.mjs",
    "tests/privateHelloDb.test.mjs",
    "tests/leftGroupDb.test.mjs",
    "tests/llmUsageDb.test.mjs",
    "tests/longMessagesDb.test.mjs",
    "tests/memoryForgetDb.test.mjs",
    "tests/memorySearchDb.test.mjs",
    "tests/noFilterDb.test.mjs",
    "tests/oauthLinkDb.test.mjs",
    "tests/pulseNightDb.test.mjs",
    "tests/pulseToolsDb.test.mjs",
    "tests/reauthDb.test.mjs",
    "tests/remindersDb.test.mjs",
    "tests/groupRemindersDb.test.mjs",
    "tests/signinDb.test.mjs",
    "tests/skipDatesDb.test.mjs",
    "tests/usermcpStoreDb.test.mjs",
    "tests/voiceNoteDb.test.mjs",
    "tests/groupFilesDb.test.mjs",
    "tests/groupHistoryDb.test.mjs",
    "tests/groupSheetsDb.test.mjs",
    "tests/sheetPassDb.test.mjs",
    "tests/dmPicturesDb.test.mjs",
    "tests/creditsOutageDb.test.mjs",
    "tests/creditsBacklogDb.test.mjs",
    "tests/limitCatchUpDb.test.mjs",
    "tests/modelAlertDb.test.mjs",
    "tests/voiceUsageDb.test.mjs",
    "tests/postedCodeDb.test.mjs",
    "tests/quoteBrakeDb.test.mjs",
    "tests/helloCountDb.test.mjs",
];

async function main() {
    let argv = process.argv.slice(2);
    // One file at a time: every suite shares the one database, and
    // mongo.test.mjs deletes by chat id and queries all groups.
    if (!argv.length) argv = [process.execPath, "--test", "--test-concurrency=1", ...DB_SUITES];

    let server = null;
    const env = { ...process.env };
    if (env.TEST_DATABASE_URL) {
        console.error("with-mongo: TEST_DATABASE_URL is set, using it (no mongod started)");
    } else {
        const { MongoMemoryServer } = await import("mongodb-memory-server-core");
        server = await MongoMemoryServer.create();
        env.TEST_DATABASE_URL = server.getUri("gepetel_test");
        console.error(`with-mongo: throwaway mongod at ${env.TEST_DATABASE_URL}`);
    }

    let stopping = null;
    const stop = () => (stopping ??= server ? server.stop().catch(e => console.error("with-mongo: stop failed:", e.message)) : Promise.resolve());

    const child = spawn(argv[0], argv.slice(1), { cwd: root, env, stdio: "inherit" });
    // Ctrl-C reaches the child through the terminal's process group; a SIGTERM
    // sent to us alone (CI cancelling a job) does not, so forward both. Either
    // way the mongod is stopped before we go — no orphan holding a port.
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { child.kill(sig); });

    const code = await new Promise(resolve => {
        child.on("error", e => { console.error(`with-mongo: could not run ${argv[0]}: ${e.message}`); resolve(127); });
        child.on("exit", (c, s) => resolve(c ?? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGKILL: 9 }[s] || 0)));
    });
    try { await stop(); } finally { process.exit(code); }
}

main().catch(async e => { console.error("with-mongo:", e.stack || e.message); process.exit(1); });
