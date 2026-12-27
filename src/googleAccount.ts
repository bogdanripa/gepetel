// Gepetel's OWN Google account: the one the groups' sheets live in
// (groupSheets.ts). Not anybody's connector — it is signed in once, by the
// owner, on /google-account (admin.ts), and no chat can reach or change it.
//
// It has an OAuth client of its own, made in a Google Cloud project of its own,
// and never the one in MCP_OAUTH_CLIENTS: that one is verified by Google for
// gmail.modify and calendar.events, and must not ask for a scope that isn't in
// its submission (mcp.ts, discoverOAuth). A service account would not do
// either: Google gives those no Drive storage, so they can't own a sheet.
//
// The only scope is drive.file: files this app made, and nothing else in the
// account. The client secret and the refresh token are sealed at rest
// (secrets.ts) and never logged.
import mongoose from "mongoose";
import crypto from "node:crypto";
import secrets from "./secrets.js";
import tg from "./telegram.js";
import { publicBaseUrl } from "./util.js";

type Fetch = typeof fetch;
export const SCOPE = "https://www.googleapis.com/auth/drive.file";
/** Marks a login started here, on the callback address it shares with the connectors. */
export const STATE_PREFIX = "own-";
const STATE_TTL_MS = 20 * 60_000;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 20_000;

const schema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },   // always "google"
    client_sealed: { type: String, default: "" },          // { client_id, client_secret }
    refresh_sealed: { type: String, default: "" },
    email: { type: String, default: "" },
    broken: { type: Boolean, default: false },             // Google refused the login; sign in again
    state: { type: String, default: "" },
    verifier_sealed: { type: String, default: "" },
    state_at: { type: Date, default: null },
});
const BotAccount: mongoose.Model<any> = (mongoose.models.BotAccount as any) || mongoose.model("BotAccount", schema);
const KEY = { key: "google" };

let row: { at: number; value: any } | null = null;
let access: { token: string; until: number } | null = null;
let refreshing: Promise<string> | null = null;
/** For the tests, and after every change made here. */
export function forgetCached(): void { row = null; access = null; }

async function account(): Promise<any> {
    if (!row || Date.now() - row.at > 60_000) row = { at: Date.now(), value: await BotAccount.findOne(KEY).lean() };
    return row.value;
}
async function change(set: Record<string, any>): Promise<void> {
    await BotAccount.updateOne(KEY, { $set: set }, { upsert: true });
    forgetCached();
}

export type Status = { hasClient: boolean; connected: boolean; broken: boolean; email: string };
export async function status(): Promise<Status> {
    const a = await account();
    return { hasClient: !!a?.client_sealed, connected: !!a?.refresh_sealed && !a?.broken, broken: !!a?.broken, email: a?.email || "" };
}
/** Is there an account to put a sheet in? Never throws: without one, sheets are simply not offered. */
export async function ready(): Promise<boolean> {
    try { return (await status()).connected; } catch { return false; }
}

const redirectUri = () => `${publicBaseUrl()}/oauth/callback`;

export async function setClient(clientId: string, clientSecret: string): Promise<void> {
    const client_id = String(clientId || "").trim(), client_secret = String(clientSecret || "").trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client_id) || !client_secret) throw new Error("That doesn't look like a client ID (it ends in .apps.googleusercontent.com) and its secret.");
    // A refresh token belongs to the client that got it.
    await change({ client_sealed: secrets.seal({ client_id, client_secret }), refresh_sealed: "", broken: false });
}

/** Where to send the owner's browser to sign in. */
export async function startLogin(): Promise<string> {
    const client = secrets.open<any>((await account())?.client_sealed);
    if (!client) throw new Error("Save the client ID and secret first.");
    const state = STATE_PREFIX + crypto.randomBytes(24).toString("base64url");
    const verifier = crypto.randomBytes(48).toString("base64url");
    await change({ state, verifier_sealed: secrets.seal(verifier), state_at: new Date() });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    for (const [k, v] of Object.entries({
        response_type: "code", client_id: client.client_id, redirect_uri: redirectUri(), scope: SCOPE, state,
        code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
        // offline + consent, or Google issues no refresh token.
        access_type: "offline", prompt: "consent select_account",
    })) url.searchParams.set(k, v);
    return url.toString();
}
export const isOwnLogin = (state: string) => String(state || "").startsWith(STATE_PREFIX);

async function tokenRequest(form: Record<string, string>, f: Fetch): Promise<{ status: number; data: any }> {
    const client = secrets.open<any>((await account())?.client_sealed);
    if (!client) throw new Error("no Google client is set up");
    const r = await f(TOKEN_URL, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(TIMEOUT_MS),
        body: new URLSearchParams({ ...form, client_id: client.client_id, client_secret: client.client_secret }).toString(),
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
}

/** Google sent the browser back. Keeps the login only once both APIs answer to it. */
export async function finishLogin(state: string, code: string, f: Fetch = fetch): Promise<{ email: string }> {
    // Taken once, whatever comes of it.
    const a: any = isOwnLogin(state) ? await BotAccount.findOneAndUpdate({ ...KEY, state, state_at: { $gt: new Date(Date.now() - STATE_TTL_MS) } }, { $set: { state: "", verifier_sealed: "" } }).lean() : null;
    if (!a) throw new Error("This login has expired. Start it again from /google-account.");
    const { status: code_, data } = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri(), code_verifier: secrets.open<string>(a.verifier_sealed) || "" }, f);
    if (code_ >= 400 || !data.access_token) throw new Error(`Google refused the login (${String(data.error_description || data.error || code_).slice(0, 200)}).`);
    if (!String(data.scope || "").split(" ").includes(SCOPE)) throw new Error("The permission to create files was left unticked on Google's screen. Start again and tick it.");
    if (!data.refresh_token) throw new Error("Google sent no lasting login. Start it again.");
    const headers = { authorization: `Bearer ${data.access_token}` };
    const about = await f("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!about.ok) throw new Error(`The Google Drive API doesn't answer (${about.status}). Enable it in the Cloud project, then sign in again.`);
    // A sheet that doesn't exist: any answer about the sheet will do, only "this API is off" won't.
    const probe = await f("https://sheets.googleapis.com/v4/spreadsheets/none?fields=spreadsheetId", { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (probe.status === 401 || /SERVICE_DISABLED|has not been used|is disabled/i.test(await probe.text())) throw new Error(`The Google Sheets API doesn't answer (${probe.status}). Enable it in the Cloud project, then sign in again.`);
    const email = String(((await about.json().catch(() => ({}))) as any)?.user?.emailAddress || "");
    await change({ refresh_sealed: secrets.seal(data.refresh_token), email, broken: false });
    return { email };
}

export async function disconnect(): Promise<void> { await change({ refresh_sealed: "", broken: false }); }

async function refresh(f: Fetch): Promise<string> {
    const a = await account();
    const refresh_token = a?.broken ? null : secrets.open<string>(a?.refresh_sealed);
    if (!refresh_token) throw new Error("no Google account is signed in");
    const { status: code, data } = await tokenRequest({ grant_type: "refresh_token", refresh_token }, f);
    if (data.access_token) {
        access = { token: String(data.access_token), until: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 120_000 };
        return access.token;
    }
    if (["invalid_grant", "invalid_client", "unauthorized_client", "deleted_client"].includes(String(data.error))) {
        console.error(`[sheets] Google refused Gepetel's own login: ${data.error}`);
        await change({ broken: true });
        tg.notify(`📄 *Gepetel's Google account is signed out* (${tg.escapeMarkdown(String(data.error))}). Group sheets are off until you sign it in again: ${publicBaseUrl()}/google-account`).catch(() => {});
    }
    throw new Error(`Google gave no access (${data.error || code})`);
}
/** A token for the account. `fresh`: the last one was refused. */
export async function accessToken(fresh = false, f: Fetch = fetch): Promise<string> {
    if (!fresh && access && access.until > Date.now()) return access.token;
    return refreshing ??= refresh(f).finally(() => { refreshing = null; });
}
export async function email(): Promise<string> { return (await account())?.email || ""; }

const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The page behind the admin password. */
export function page(s: Status, note = ""): string {
    const button = (action: string, label: string) => `<form method="post" action="/google-account/${action}"><button>${label}</button></form>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gepetel's Google account</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:.8rem 0}input{display:block;width:100%;box-sizing:border-box;padding:.5rem;font:inherit}button{padding:.5rem 1rem;font:inherit;margin:.4rem 0}.note{padding:.6rem .8rem;background:#fff3cd;border-radius:6px}</style></head><body>
<h1>Gepetel's Google account</h1>
${note ? `<p class="note">${esc(note)}</p>` : ""}
<p>${s.connected ? `Signed in as <b>${esc(s.email || "an account with no visible address")}</b>. Groups can have sheets.` : s.broken ? `Google signed <b>${esc(s.email)}</b> out. Sheets are off until you sign in again.` : "Not signed in. Sheets are off."}</p>
${s.hasClient ? button("connect", s.connected ? "Sign in with another account" : "Sign in with Google") : ""}
${s.connected ? button("disconnect", "Disconnect") : ""}
<h2>${s.hasClient ? "Replace the OAuth client" : "1. The OAuth client"}</h2>
<form method="post" action="/google-account/client" autocomplete="off">
<label>Client ID <input name="client_id" required></label>
<label>Client secret <input name="client_secret" type="password" required></label>
<button>Save</button></form>
<p>Its redirect URI must be <code>${esc(redirectUri())}</code>.</p>
</body></html>`;
}

export default { ready, status, setClient, startLogin, finishLogin, isOwnLogin, disconnect, accessToken, email, page, forgetCached, SCOPE };
