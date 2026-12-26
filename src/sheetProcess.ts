// Workbooks are read in a process of their own (GEP-341).
//
// They come from strangers, and a file of 54 KB can take 16 seconds and 2 GB to
// read on the Pi. In this process that would hold up every chat and call. Not
// in a worker thread either: when V8 can't get memory at a worker's limit it
// aborts the whole app, which nothing can catch (GEP-342).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { DocumentRead } from "./readable.js";

const CHILD = fileURLToPath(new URL("./sheetChild.js", import.meta.url));
export const TIME_LIMIT = 5000;
/** V8's heap only; the whole process can take some 300 MB more. */
const HEAP_MB = 512;
/** Many times what a result can be (readable.MAX_TEXT). */
const MAX_OUTPUT = 256 * 1024;
// An abort at the memory limit would leave a core file of some 700 MB in the
// container. `exec` makes the child Node itself, so that a kill reaches it.
const START = 'ulimit -c 0; exec "$0" "$@"';

/** What the child wrote, if it is a result; throws when it isn't. */
function result(output: string): DocumentRead | null {
    const read = JSON.parse(output);
    if (read === null) return null;
    if (typeof read.text !== "string" || typeof read.partial !== "boolean") throw new Error("not a result");
    return { text: read.text, partial: read.partial };
}

/** Settles when the child has closed. Rejects unless it ended well. */
function run(data: Buffer, entry: string, timeLimit: number): Promise<DocumentRead | null> {
    return new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", START, process.execPath, `--max-old-space-size=${HEAP_MB}`, entry],
            { env: {}, stdio: ["pipe", "pipe", "ignore"] });
        const output: Buffer[] = [];
        let size = 0, stopped = "";
        const stop = (why: string) => { stopped ||= why; child.kill("SIGKILL"); };
        const timer = setTimeout(() => stop(`over ${timeLimit} ms`), timeLimit);
        child.on("error", e => {
            if (child.pid !== undefined) return;   // it is running: "close" will follow
            clearTimeout(timer);
            reject(e);
        });
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            if (stopped || code !== 0) return reject(new Error(stopped || `ended with ${signal ?? code}`));
            try { resolve(result(Buffer.concat(output).toString("utf8"))); } catch (e) { reject(e); }
        });
        // Both are missing when the process couldn't be started.
        child.stdout?.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_OUTPUT) stop("too much output"); else output.push(chunk);
        });
        // A child that ends before it took the whole file: EPIPE here, which
        // would end the app if nothing listened. "close" says how it ended.
        child.stdin?.on("error", () => {});
        child.stdin?.end(data);
    });
}

let last: Promise<unknown> = Promise.resolve();

/** `sheet.readWorkbook` in a child process, one at a time: each may take more
 *  memory than the Pi has for several. Null, too, when the child hits a limit
 *  or fails in any other way. Never rejects. The options are for the tests. */
export function readWorkbookApart(data: Buffer, { entry = CHILD, timeLimit = TIME_LIMIT } = {}): Promise<DocumentRead | null> {
    const read = last.then(() => run(data, entry, timeLimit)).catch(e => {
        console.error("workbook not read:", e?.message || e);
        return null;
    });
    last = read;
    return read;
}

export default { readWorkbookApart, TIME_LIMIT };
