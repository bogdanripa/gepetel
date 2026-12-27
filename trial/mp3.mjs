// Right channel (Gepetel) of each read_*.wav, silence trimmed between and around, to mono 48 kbit/s MP3.
import fs from "fs"; import vm from "vm"; const c = vm.createContext({}); vm.runInContext(fs.readFileSync("/t/lame.js", "utf8") + ";globalThis.L=lamejs", c);
for (const f of fs.readdirSync("/d").filter(f => /^read_.*wav$/.test(f))) { const w = fs.readFileSync("/d/" + f), R = JSON.parse(fs.readFileSync("/d/" + f.replace("wav", "json"))); const n = (w.length - 44) / 4;
  const cut = (a, b) => { a = Math.max(0, Math.round(a * 24000)); b = Math.min(n, Math.round(b * 24000)); const o = new Int16Array(b - a); for (let i = a; i < b; i++) o[i - a] = w.readInt16LE(46 + i * 4); return o; };
  const seg = m => { const s = R.loud.filter(x => x[0] >= m[0] - .1 && x[0] < m[1]); return cut(s[0][0] - .1, s.at(-1)[1] + .25); };
  const e = new c.L.Mp3Encoder(1, 24000, 48), out = []; for (const p of [seg(R.markRomanian), new Int16Array(12000), seg(R.markEnglish)]) for (let i = 0; i < p.length; i += 1152) out.push(Buffer.from(e.encodeBuffer(p.subarray(i, i + 1152)))); out.push(Buffer.from(e.flush()));
  fs.writeFileSync("/d/" + f.replace("wav", "mp3"), Buffer.concat(out)); console.log(f, Buffer.concat(out).length); }
