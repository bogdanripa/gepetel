// What an Apple calendar connection keeps (appleCal.ts): the Apple login, and
// the half-done connections waiting for someone to fill in the page.
//
// The login is an Apple ID and an app-specific password. That password opens
// more than a calendar — iCloud mail and contacts take it too — so it is kept
// here, sealed, and nowhere else: the connector row holds only a random token
// of ours, which is what travels to OpenAI and back with every calendar call.
// The token is stored hashed; the login can be found by it and by nothing else.

import mongoose from "mongoose";
import crypto from "crypto";
import secrets from "./secrets.js";

const AccountSchema = new mongoose.Schema({
    token_hash: { type: String, required: true, unique: true },
    login_sealed: { type: String, required: true },      // secrets.seal({ appleId, appPassword })
    chat_id: { type: String, required: true, index: true },
    createdAt: { type: Date, default: Date.now },
});
const AppleAccount = mongoose.models.AppleAccount || mongoose.model("AppleAccount", AccountSchema);

const PendingSchema = new mongoose.Schema({
    state: { type: String, required: true, unique: true },
    chat_id: { type: String, required: true },
    requester: { type: String, required: true },         // phone digits — access was checked when this was made
    requester_name: { type: String, default: "" },
    language: { type: String, default: "English" },
    // The connection this one takes the place of (a login Apple stopped accepting).
    replaces: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
});
PendingSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const ApplePending = mongoose.models.ApplePending || mongoose.model("ApplePending", PendingSchema);

/** Long enough to go and make an app-specific password on another screen. */
export const PENDING_TTL_MS = 24 * 3600_000;
/** A link sent because the login stopped working is read hours later. */
export const REPLACE_TTL_MS = 7 * 24 * 3600_000;
/** Wrong passwords on one link before it stops taking any. */
export const MAX_ATTEMPTS = 8;

export const hashToken = (token: string) => crypto.createHash("sha256").update(String(token || "")).digest("hex");
export const newToken = () => crypto.randomBytes(32).toString("base64url");

export type Pending = { state: string; chat_id: string; requester: string; requester_name: string; language: string; replaces: string; attempts: number };

export async function startPending(x: { chatId: string; requester: string; requesterName?: string; language?: string; replaces?: string; ttlMs?: number }): Promise<string> {
    const state = crypto.randomBytes(18).toString("base64url");
    await ApplePending.create({
        state, chat_id: x.chatId, requester: String(x.requester || "").replace(/\D/g, ""), requester_name: x.requesterName || "",
        language: x.language || "English", replaces: x.replaces || "", expiresAt: new Date(Date.now() + (x.ttlMs ?? PENDING_TTL_MS)),
    });
    return state;
}
export async function getPending(state: string, now: Date = new Date()): Promise<Pending | null> {
    const s = String(state || "").trim();
    if (s.length < 20) return null;
    const row: any = await ApplePending.findOne({ state: s }).lean();
    // The TTL index sweeps once a minute: a row past its time is already gone.
    return row && new Date(row.expiresAt).getTime() > now.getTime() ? row : null;
}
/** One more try on this link; the count after it. */
export async function countAttempt(state: string): Promise<number> {
    const row: any = await ApplePending.findOneAndUpdate({ state }, { $inc: { attempts: 1 } }, { new: true }).lean();
    return row ? Number(row.attempts) : MAX_ATTEMPTS + 1;
}
export async function finishPending(state: string): Promise<void> { await ApplePending.deleteOne({ state }); }

/** Keep a login; the token that finds it again. */
export async function saveLogin(login: { appleId: string; appPassword: string }, chatId: string): Promise<string> {
    const token = newToken();
    await AppleAccount.create({ token_hash: hashToken(token), login_sealed: secrets.seal(login), chat_id: chatId });
    return token;
}
export async function loginFor(token: string): Promise<{ appleId: string; appPassword: string } | null> {
    if (!token) return null;
    const row: any = await AppleAccount.findOne({ token_hash: hashToken(token) }).lean();
    const login: any = row ? secrets.open(row.login_sealed) : null;
    return login?.appleId && login?.appPassword ? { appleId: String(login.appleId), appPassword: String(login.appPassword) } : null;
}
/** The connection is gone: so is the login it held. */
export async function forgetLogin(token: string): Promise<void> {
    if (token) await AppleAccount.deleteOne({ token_hash: hashToken(token) });
}

export default { startPending, getPending, countAttempt, finishPending, saveLogin, loginFor, forgetLogin, hashToken, newToken, PENDING_TTL_MS, REPLACE_TTL_MS, MAX_ATTEMPTS };
