// The gate in front of every test that writes to a real database (GEP-181).
//
// These suites create and delete documents, and mongo.test.mjs queries every
// group in whatever database it is pointed at. So the URL has to be a
// throwaway, and "the test said so in a comment" is not a gate. This is in the
// test files, not only in scripts/with-mongo.mjs, because
// `TEST_DATABASE_URL=… node --test tests/x.test.mjs` never passes through the
// harness.
//
//   testDbUrl()  → TEST_DATABASE_URL, or null when unset (the suite skips, so
//                  a plain `npm test` stays safe). THROWS — failing the file
//                  rather than skipping it — when the URL is not a throwaway:
//                  a refused URL must be loud, a skip would read as a pass.
//
// Throwaway = every host is loopback, OR the database name ends in `_test`.
// And never the production database: refused when it names the same hosts and
// database as GEPETEL_DATABASE_URL / GEPETEL_DATABASE_URL1 (what src/mongo.ts
// connects to), whatever the rest of the string says.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** { scheme, hosts: [lowercase host without port], db } — or null if it isn't a mongodb URL.
 *  Hand-parsed: `new URL` rejects the multi-host form (`h1:27017,h2:27017`). */
export function parseMongoUrl(url) {
  const m = /^(mongodb(?:\+srv)?):\/\/([^/?]*)(?:\/([^?]*))?/i.exec(String(url || "").trim());
  if (!m) return null;
  const authority = m[2].slice(m[2].lastIndexOf("@") + 1);   // drop user:pass@
  const hosts = authority.split(",").filter(Boolean).map(h => {
    h = h.toLowerCase();
    if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);   // [::1]:27017
    return h.replace(/:\d+$/, "");
  });
  let db = m[3] || "";
  try { db = decodeURIComponent(db); } catch { /* keep it raw */ }
  return { scheme: m[1].toLowerCase(), hosts, db };
}

/** Why `url` may not be used as a test database, or null if it may. */
export function refusal(url, env = process.env) {
  const p = parseMongoUrl(url);
  if (!p || !p.hosts.length) return "it is not a mongodb:// or mongodb+srv:// URL";
  for (const name of ["GEPETEL_DATABASE_URL", "GEPETEL_DATABASE_URL1"]) {
    const prod = env[name];
    if (!prod) continue;
    if (String(prod).trim() === String(url).trim()) return `it is ${name}, the database the app itself uses`;
    const q = parseMongoUrl(prod);
    if (q && q.db === p.db && [...q.hosts].sort().join(",") === [...p.hosts].sort().join(","))
      return `it names the same hosts and database as ${name}, the database the app itself uses`;
  }
  const loopback = p.scheme === "mongodb" && p.hosts.every(h => LOOPBACK.has(h));
  if (loopback || /_test$/.test(p.db)) return null;
  return "it is neither on this machine (localhost) nor a database whose name ends in _test";
}

/** TEST_DATABASE_URL if it is safe to write to, null if unset; throws otherwise. */
export function testDbUrl(env = process.env) {
  const url = env.TEST_DATABASE_URL;
  if (!url) return null;
  const why = refusal(url, env);
  if (why) throw new Error(`TEST_DATABASE_URL refused: ${why}. These tests create and delete documents — point it at a throwaway (npm run test:db starts one for you).`);
  return url;
}
