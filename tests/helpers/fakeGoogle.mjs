// A Google that keeps sheets in memory: the token endpoint, and the parts of
// the Sheets and Drive APIs groupSheets.ts uses. `fetch` is a stand-in for the
// global one. Loaded with --import into a running app (FAKE_GOOGLE=1), it takes
// Google's addresses only, and GET http://fake.google/ on the test's side is
// replaced by a file: the state is written to FAKE_GOOGLE_STATE after each call.
import fs from "node:fs";

export function fakeGoogle() {
  const g = { files: {}, calls: [], fail: null, scope: "https://www.googleapis.com/auth/drive.file", refreshError: "", refuseToken: "", seq: 0 };
  const res = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status, message) => res({ error: { message } }, status);
  const cellOf = v => { const x = v?.userEnteredValue; return x ? String(x.stringValue ?? x.numberValue ?? x.formulaValue ?? "") : ""; };
  const put = (rows, r, c, v) => { while (rows.length <= r) rows.push([]); while (rows[r].length <= c) rows[r].push(""); rows[r][c] = v; };
  const trim = rows => { const t = rows.map(r => { const x = [...r]; while (x.length && x.at(-1) === "") x.pop(); return x; }); while (t.length && !t.at(-1).length) t.pop(); return t; };
  g.fetch = async (url, o = {}) => {
    const u = new URL(String(url)), method = o.method || "GET";
    if (u.host === "oauth2.googleapis.com") {
      const f = Object.fromEntries(new URLSearchParams(o.body));
      g.calls.push(["TOKEN", f.grant_type, f]);
      if (f.grant_type === "refresh_token") return g.refreshError ? res({ error: g.refreshError }, 400) : res({ access_token: `at-${++g.seq}`, expires_in: 3600 });
      return res({ access_token: `at-${++g.seq}`, refresh_token: "rt-1", expires_in: 3600, scope: g.scope });
    }
    const body = o.body ? JSON.parse(o.body) : undefined, path = decodeURIComponent(u.pathname), key = `${method} ${path}`;
    g.calls.push([method, path, body]);
    if (!/^Bearer at-/.test(o.headers?.authorization || "") || (g.refuseToken && o.headers.authorization === `Bearer ${g.refuseToken}`)) return no(401, "bad token");
    if (g.fail?.re.test(key)) return no(g.fail.status, g.fail.message || "made to fail");
    if (path === "/drive/v3/about") return res({ user: { emailAddress: "gepetel.bot@example.com" } });
    if (method === "POST" && path === "/v4/spreadsheets") {
      const id = `SHEETID${++g.seq}xxxxxxxx`, s = body.sheets[0];
      g.files[id] = { title: body.properties.title, tab: s.properties.title, tabId: s.properties.sheetId, rows: trim(s.data[0].rowData.map(r => (r.values || []).map(cellOf))), role: null, rowCount: 1000 };
      return res({ spreadsheetId: id });
    }
    const m = /^\/(?:v4\/spreadsheets|drive\/v3\/files)\/([^/:]+)(.*)$/.exec(path), f = m && g.files[m[1]];
    if (!f) return no(404, "not found");
    const rest = m[2];
    if (rest === "/permissions" && method === "GET") return res({ permissions: [{ id: "owner1", type: "user" }, ...(f.role ? [{ id: "anyoneWithLink", type: "anyone" }] : [])] });
    if (rest === "/permissions") { f.role = body.role; f.discovery = body.allowFileDiscovery; return res({ id: "anyoneWithLink" }); }
    if (rest === "/permissions/anyoneWithLink") {
      if (!f.role) return no(404, "no permission");
      if (method === "DELETE") { f.role = null; return res(null, 204); }
      f.role = body.role; return res({});
    }
    if (rest === ":batchUpdate") {
      for (const r of body.requests) {
        const x = r.updateCells, a = r.appendCells, d = r.deleteDimension;
        if (x?.range) f.rows = x.rows.map(q => (q.values || []).map(cellOf));
        else if (x) x.rows.forEach((q, i) => q.values.forEach((v, j) => put(f.rows, x.start.rowIndex + i, x.start.columnIndex + j, cellOf(v))));
        if (d) f.rows.splice(d.range.startIndex, d.range.endIndex - d.range.startIndex);
        if (a) f.rows.push(...a.rows.map(q => (q.values || []).map(cellOf)));
        if (r.updateSpreadsheetProperties) f.title = r.updateSpreadsheetProperties.properties.title;
        f.rows = trim(f.rows);
      }
      return res({});
    }
    if (rest.startsWith("/values/")) return res({ values: f.rows });
    if (path.startsWith("/drive/")) { Object.assign(f, body); return res({}); }
    return res({ sheets: [{ properties: { sheetId: f.tabId, title: f.tab, index: 0, gridProperties: { rowCount: f.rowCount, columnCount: 26 } } }] });
  };
  return g;
}

if (process.env.FAKE_GOOGLE_STATE) {
  const g = fakeGoogle(), real = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    if (!/^https:\/\/(oauth2|sheets|www)\.googleapis\.com\//.test(String(url?.url || url))) return real(url, o);
    const r = await g.fetch(url, o);
    fs.writeFileSync(process.env.FAKE_GOOGLE_STATE, JSON.stringify(g.files));
    return r;
  };
}
