// GEP-355 trial. Own process; no database, no messages, no calls, no alerts: every secret but the OpenAI key is dropped first.
for (const k of Object.keys(process.env)) if (!["OPENAI_API_KEY","PATH","HOME"].includes(k)) delete process.env[k];
import fs from "fs"; import { createRequire } from "module";
const WebSocket = createRequire("/srv/package.json")("ws");
const V = (await import("/srv/dist/voice.js")).default;
const D = "/tmp/gep355/", KEY = process.env.OPENAI_API_KEY, RATE = 24000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => String(s).replaceAll(KEY, "***").replace(/sk-[\w*-]+/g, "***");
const spentF = D + "spent.txt";
const spent = () => fs.existsSync(spentF) ? fs.readFileSync(spentF, "utf8").trim().split("\n").reduce((a, x) => a + Number(x), 0) : 0;
const pay = x => fs.appendFileSync(spentF, x.toFixed(5) + "\n");
export const LINES = {
  a: "Salut! Auzi, tu cum te numești, de fapt?",
  b: "Bun. Spune-mi, ce am mâine în calendar?",
  c: "Serios? Iar la dentist?",
  d: "Vorbește puțin mai tare, te rog, că nu te aud bine.",
  e: "Can we switch to English for a second? What time was the dentist again?",
  f1: "Bine, hai înapoi pe română. Pune-mi, te rog, un reminder diseară la opt,",
  f2: "să o sun pe mama.",
  g: "Mersi mult, asta a fost tot. Pa pa!",
  h: "Thanks a lot, that's all I needed. Bye!",
};
async function tts(k) {
  const f = D + k + ".pcm"; if (fs.existsSync(f)) return;
  const r = await fetch("https://api.openai.com/v1/audio/speech", { method: "POST", headers: { Authorization: "Bearer " + KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", voice: "nova", input: LINES[k], instructions: "Native speaker of the language of the text (Romanian or English), casual phone call, normal pace.", response_format: "pcm" }) });
  if (!r.ok) throw new Error("tts " + r.status + " " + clean(await r.text()));
  let b = Buffer.from(await r.arrayBuffer()); fs.writeFileSync(f, b.subarray(0, b.length & ~1)); pay(b.length / 48000 / 60 * 0.02);
}
const rms = b => { let s = 0, n = b.length >> 1; for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 2); s += v * v; } return n ? Math.sqrt(s / n) : 0; };
function wav(f, l, r) { const n = Math.max(l.length, r.length) >> 1, o = Buffer.alloc(44 + n * 4);
  o.write("RIFF"); o.writeUInt32LE(36 + n * 4, 4); o.write("WAVEfmt ", 8); o.writeUInt32LE(16, 16); o.writeUInt16LE(1, 20); o.writeUInt16LE(2, 22); o.writeUInt32LE(RATE, 24); o.writeUInt32LE(RATE * 4, 28); o.writeUInt16LE(4, 32); o.writeUInt16LE(16, 34); o.write("data", 36); o.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { if (i * 2 < l.length) o.writeInt16LE(l.readInt16LE(i * 2), 44 + i * 4); if (i * 2 < r.length) o.writeInt16LE(r.readInt16LE(i * 2), 46 + i * 4); } fs.writeFileSync(f, o); }

async function call({ model, voice, name, extra = {}, attach, drive, greet = true, maxS = 170 }) {
  if (spent() > 4) throw new Error("budget guard");
  const env = { VOICE_MODEL: model, ...(voice ? { VOICE_VOICE: voice } : {}) };
  const who = { author: "Andrei", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" };
  const session = { ...V.liveSession(who, env), ...extra };
  session.audio = { ...session.audio, format: { type: "audio/pcm", rate: RATE } };
  const R = { name, model, voice: session.audio.output.voice, log: [], types: {}, asks: [], would: [] };
  const t0 = Date.now(), T = () => (Date.now() - t0) / 1000, log = (k, v) => R.log.push([+T().toFixed(2), k, v]);
  const lines = []; let handed = 0, secs = null, started = false, over = false, lastOutDelta = 0, byeT;
  const heard = Buffer.alloc(RATE * 2 * (maxS + 30)), sent = Buffer.alloc(RATE * 2 * (maxS + 30));
  let play = 0, lastLoud = 0, loud = [];  // seconds
  let queue = Buffer.alloc(0), pos = 0;
  const S = { log, lines, R, T, pending: 0, answeredAt: 0, lastLoud: () => lastLoud, loud, over: () => over,
    say: async k => { const b = fs.readFileSync(D + k + ".pcm"); const at = T(); log("caller>", k); queue = Buffer.concat([queue, b]); while (queue.length && !over) await sleep(20); log("caller.", k); return [at, T()]; } };
  const ws = new WebSocket("wss://api.openai.com/v1/live/sessions", { headers: { Authorization: "Bearer " + KEY } });
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o)); S.send = send;
  let done; const ended = new Promise(r => done = r);
  const see = (bag, ev) => { const e = bag[ev.type] ||= { n: 0, keys: Object.keys(ev).join(",") }; e.n++; };
  ws.on("open", () => send({ type: "session.start", event_id: "event_start", session }));
  ws.on("unexpected-response", (_q, r) => { log("http", r.statusCode); let b = ""; r.on("data", d => b += d); r.on("end", () => { R.refused = r.statusCode + " " + clean(b).slice(0, 500); over = true; done(); }); });
  ws.on("error", e => { log("wserr", clean(e.message)); });
  ws.on("close", c => { log("wsclose", c); over = true; done(); });
  ws.on("message", buf => { let ev; try { ev = JSON.parse(buf); } catch { return; } see(R.types, ev);
    if (Number.isFinite(Number(ev.usage?.seconds))) { secs = Number(ev.usage.seconds); R.usage = ev.usage; }
    if (ev.type === "session.output_audio.delta") {
      const b = Buffer.from(ev.delta || ev.audio || "", "base64"); if (play < T()) play = T();
      let o = Math.round(play * RATE) * 2; b.copy(heard, Math.min(o, heard.length));
      for (let i = 0; i + 960 <= b.length; i += 960) if (rms(b.subarray(i, i + 960)) > 250) { const s = play + i / 48000; if (!loud.length || s - loud.at(-1)[1] > 0.35) loud.push([s, s + .02]); else loud.at(-1)[1] = s + .02; lastLoud = s + .02; }
      play += b.length / 48000;
    } else if (ev.type === "session.started") { started = true; const s = { ...ev.session }; delete s.instructions; R.started = s; log("started"); 
      if (greet) send({ type: "session.commentary.append", event_id: "g", delegation_id: null, content: V.greeting(who.language, false, who.author) });
      if (attach) { const a = new WebSocket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(ev.session.id)}/attach`, { headers: { Authorization: "Bearer " + KEY } }); R.attach = {}; a.on("message", m => { try { const e = JSON.parse(m); see(R.attach, e); if (e.usage) R.attachUsage = e.usage; } catch {} }); a.on("error", e => R.attachErr = clean(e.message)); a.on("unexpected-response", (_q, r) => R.attachErr = "http " + r.statusCode); }
    } else if (ev.type === "session.input_transcript.delta") { V.addDelta(lines, "them", String(ev.delta)); log("in", ev.delta); clearTimeout(byeT); }
    else if (ev.type === "session.output_transcript.delta") { V.addDelta(lines, "gepetel", String(ev.delta)); log("out", ev.delta);
      clearTimeout(byeT); byeT = setTimeout(() => { const m = [...lines].reverse().find(l => l.who === "gepetel"), i = lines.lastIndexOf(m), th = lines.findLastIndex(l => l.who === "them");
        const theirs = th >= 0 && V.isGoodbye(lines[th].text); if (V.isGoodbye(m.text) || (theirs && i > th)) { R.would.push([+T().toFixed(1), m.text.trim().slice(-60)]); log("WOULD HANG UP"); } }, V.GOODBYE_GRACE_MS); }
    else if (ev.type === "session.delegation.created") { const id = String(ev.delegation?.id || ev.delegation_id || ev.id || ""); const from = handed, req = V.delegatedRequest(lines, from); handed = lines.length; R.asks.push({ t: +T().toFixed(2), req, step: S.step }); R.delegation ||= ev; log("ASK", req); S.pending++;
      setTimeout(() => { const st = S.step; const a = st === "f" ? "Gata, ți-am pus reminder diseară la 20:00: să o suni pe mama." : st === "b" ? "Mâine ai două lucruri: la 10:00 ședință cu Ioana, iar la 15:00 dentist, pe strada Florilor." : "Dentistul e mâine la 15:00, pe strada Florilor."; send({ type: "session.commentary.append", event_id: "a" + Date.now(), delegation_id: id, content: "The answer (say it back faithfully, spoken): " + a }); S.pending--; S.answeredAt = T(); log("ANSWERED"); }, 4000); }
    else if (ev.type === "session.closed") { log("closed", ev.reason); R.closed = ev; ws.close(); }
    else if (ev.type === "error") { log("error", clean(JSON.stringify(ev.error || ev))); if (!started) { R.refused = clean(JSON.stringify(ev.error || ev)); ws.close(); } }
    else if (!/usage/.test(ev.type)) log("ev", clean(JSON.stringify(ev)).slice(0, 200));
  });
  // microphone: 40 ms frames in real time, silence between the lines
  const mic = (async () => { while (!started && !over) await sleep(10); let n = Math.round(T() / .04); while (!over) { const due = Math.floor(T() / .04); while (n <= due) { const f = Buffer.alloc(1920); const k = queue.subarray(0, 1920); k.copy(f); queue = queue.subarray(k.length); f.copy(sent, Math.min(n * 1920, sent.length)); send({ type: "session.input_audio.append", audio: f.toString("base64") }); n++; } await sleep(10); } })();
  const guard = setTimeout(() => { log("guard"); send({ type: "session.close" }); setTimeout(() => ws.terminate(), 5000); }, maxS * 1000);
  while (!started && !over) await sleep(20);
  if (started) { await drive(S).catch(e => log("drive", e.message)); send({ type: "session.close" }); setTimeout(() => ws.terminate(), 8000).unref(); }
  await ended; clearTimeout(guard); clearTimeout(byeT); await mic;
  R.seconds = secs ?? T(); pay(started ? R.seconds / 60 * 0.05 : 0); R.loud = loud.map(x => x.map(v => +v.toFixed(2))); R.lines = lines;
  const end = Math.round(Math.min(T(), maxS + 25) * RATE) * 2; wav(D + name + ".wav", sent.subarray(0, end), heard.subarray(0, end));
  fs.writeFileSync(D + name + ".json", JSON.stringify(R)); console.log(name, "done", R.refused || "", "s=" + R.seconds, "spent=" + spent().toFixed(3)); return R;
}
// Wait until he has answered and been quiet for `q` seconds.
async function quiet(S, since, q = 1.6, max = 16) { const t = S.T(); while (!S.over()) { await sleep(50); const l = S.lastLoud(); const min = Math.max(since, S.answeredAt); if (!S.pending && l > min && S.T() - l > q) return; if (S.T() - t > max + (S.pending ? 6 : 0)) { S.log("no reply"); return; } } }
const dialog = en => async S => {
  await quiet(S, 0, 1.2);
  for (const k of ["a", "b", "c", "d", "e", "f", "z"]) { S.step = k; let e;
    if (k === "f") { await S.say("f1"); await sleep(1100); [, e] = await S.say("f2"); } else [, e] = await S.say(k === "z" ? (en ? "h" : "g") : k);
    await quiet(S, e - 0.3, k === "b" || k === "f" ? 3 : 2); }
  await sleep(1500); };
export const RO = "Salut, sunt Ge-Pe-Tel. Mâine la zece ai ședință cu Ioana, iar la trei după-amiaza ajungi la dentist. Vrei să-ți pun și un reminder?";
export const EN = "Hey, this is Jeh-Peh-Tel. You've got a meeting with Joanna at ten, and the dentist at three. Want me to set a reminder?";
const reader = async S => { for (const [l, t] of [["Romanian", RO], ["English", EN]]) { const at = S.T(); S.send({ type: "session.commentary.append", event_id: "r" + l, delegation_id: null, content: `Say exactly this in ${l}, word for word, in your usual lively phone voice, and nothing more: "${t}"` }); await quiet(S, at, 2.2, 20); S.R["mark" + l] = [at, S.T()]; } };
const [mode, ...a] = process.argv.slice(2);
if (mode === "tts") { for (const k of Object.keys(LINES)) await tts(k); console.log("tts ok", spent()); }
if (mode === "read") await Promise.all(a.map(x => { const [m, v] = x.split(":"); return call({ model: m, voice: v, name: `read_${m}_${v}`, drive: reader, greet: false, maxS: 60 }).catch(e => console.log(x, clean(e.message))); }));
if (mode === "dialog") { const runs = a[0].split(",").map(Number); for (const r of runs) await Promise.all(a.slice(1).map(m => call({ model: m, name: `dialog_${m}_${r}`, attach: r === 1, drive: dialog(r === 3) }).catch(e => console.log(m, clean(e.message))))); }
console.log("END"); process.exit(0);
