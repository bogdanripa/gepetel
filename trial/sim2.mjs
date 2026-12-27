import fs from "fs"; const V = (await import("/srv/dist/voice.js")).default; const D = "/tmp/gep355/";
// Rule under test: a caller delta stops the hang-up timer only if it is speech that isn't a goodbye answering his goodbye.
for (const f of fs.readdirSync(D).filter(f => /^dialog.*json$/.test(f)).sort()) { const { log } = JSON.parse(fs.readFileSync(D + f)); const L = []; let bye = -1, due = 0; const cuts = [];
  const fire = t => { if (due && t >= due) { due = 0; const m = L.findLast(l => l.who === "gepetel"), i = m ? L.lastIndexOf(m) : -1; if (m && (V.isGoodbye(m.text) || (bye >= 0 && i > bye))) cuts.push(+t.toFixed(1)); } };
  for (const [t, k, v] of log) { if (due && t > due) fire(due); if (!v) continue;
    if (k === "in") { if (!/[\p{L}\p{N}]/u.test(v)) { const l = L.findLast(l => l.who === "them"); if (l) l.text += v; continue; }
      V.addDelta(L, "them", v); const n = L.length - 1; bye = V.isGoodbye(L[n].text) ? n : (bye === n ? -1 : bye); const m = L.findLast(l => l.who === "gepetel"); due = bye === n && m && V.isGoodbye(m.text) ? t + 2.5 : 0; }
    else if (k === "out") { V.addDelta(L, "gepetel", v); due = t + 2.5; } }
  if (due) fire(due); console.log(f, "goodbye at", log.find(x => x[1] === "caller>" && /^[gh]$/.test(x[2]))?.[0], "cuts", cuts); }
process.exit(0);
