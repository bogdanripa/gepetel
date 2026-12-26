// The process one workbook is read in, started by sheetProcess.ts: the file
// comes in on stdin, the JSON of `DocumentRead | null` goes out on stdout.
import { readWorkbook } from "./sheet.js";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
process.stdout.write(JSON.stringify(readWorkbook(Buffer.concat(chunks))));
