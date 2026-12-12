// iCloud's CalDAV server, as the transport appleCal.ts asks for.
//
// tsdav does the WebDAV: finding the account's calendar home from
// caldav.icloud.com, the time-range REPORT, the conditional PUT and DELETE. A
// client is kept for a few minutes per account, because finding the home is
// three round trips and every tool call would otherwise pay them.

import { createDAVClient } from "tsdav";
import crypto from "crypto";
import { AppleError, type Dav, type DavCalendar, type DavObject, type DavResult } from "./appleCal.js";

export const ICLOUD_CALDAV = "https://caldav.icloud.com";
const CLIENT_TTL_MS = 10 * 60_000;

export type AppleLogin = { appleId: string; appPassword: string };

type Client = Awaited<ReturnType<typeof createDAVClient>>;
const clients = new Map<string, { at: number; client: Promise<Client>; calendars?: { at: number; list: any[]; defaultPath: string } }>();
/** The list of calendars is asked for by nearly every call, and before every reply: kept this long. */
const CALENDARS_TTL_MS = 2 * 60_000;
const keyOf = (login: AppleLogin, serverUrl: string) => crypto.createHash("sha256").update(`${serverUrl}\n${login.appleId}\n${login.appPassword}`).digest("hex");

/** Apple writes an app-specific password as xxxx-xxxx-xxxx-xxxx; people paste it with spaces, or without the dashes. */
export function normalizePassword(raw: string): string {
    const s = String(raw || "").trim().replace(/\s+/g, "");
    const bare = s.replace(/-/g, "");
    return /^[a-z]{16}$/i.test(bare) ? bare.toLowerCase().replace(/(.{4})(?=.)/g, "$1-") : s;
}
export function looksLikeAppPassword(raw: string): boolean { return /^[a-z]{4}(-[a-z]{4}){3}$/.test(normalizePassword(raw)); }

const pathOf = (url: string) => { try { return new URL(url).pathname.replace(/\/?$/, "/"); } catch { return ""; } };
/**
 * The calendar their own devices put a new event in (RFC 6638): the account's
 * principal names its scheduling inbox, and the inbox names the default
 * calendar. Its path, or "" where the server does not say — never a failure.
 */
async function defaultCalendarPath(c: Client, serverUrl: string): Promise<string> {
    const ask = async (url: string, prop: string, ...names: string[]): Promise<string> => {
        const props = (await c.propfind({ url, depth: "0", props: { [prop]: {} } }))?.[0]?.props || {};
        const v = names.map(n => props[n]).find(Boolean);
        const href = typeof v === "string" ? v : typeof v?.href === "string" ? v.href : "";
        return href ? new URL(href, url).href : "";
    };
    try {
        const me = await ask(serverUrl, "d:current-user-principal", "currentUserPrincipal");
        const inbox = me && await ask(me, "c:schedule-inbox-URL", "scheduleInboxURL", "scheduleInboxUrl");
        const own = inbox && await ask(inbox, "c:schedule-default-calendar-URL", "scheduleDefaultCalendarURL", "scheduleDefaultCalendarUrl");
        return own ? pathOf(own) : "";
    } catch { return ""; }
}

/** A refusal of the login, told apart from everything else that can go wrong. */
function asAppleError(e: any): Error {
    const msg = String(e?.message || e);
    if (/invalid credentials|\b401\b/i.test(msg)) return new AppleError(401, "Apple refused the sign-in");
    return e instanceof Error ? e : new Error(msg);
}

export function icloudDav(login: AppleLogin, serverUrl: string = ICLOUD_CALDAV, now: () => number = Date.now): Dav {
    const key = keyOf(login, serverUrl);
    const client = async (): Promise<Client> => {
        const hit = clients.get(key);
        if (hit && now() - hit.at < CLIENT_TTL_MS) return hit.client;
        const made = createDAVClient({ serverUrl, credentials: { username: login.appleId, password: login.appPassword }, authMethod: "Basic", defaultAccountType: "caldav" });
        clients.set(key, { at: now(), client: made });
        // A client that could not be made is not kept: the next call tries again.
        made.catch(() => { if (clients.get(key)?.client === made) clients.delete(key); });
        for (const [k, v] of clients) if (now() - v.at > CLIENT_TTL_MS) clients.delete(k);
        return made;
    };
    const run = async <T>(fn: (c: Client) => Promise<T>): Promise<T> => {
        try { return await fn(await client()); }
        catch (e) { const err = asAppleError(e); if ((err as any).status === 401) clients.delete(key); throw err; }
    };
    const result = (r: any): DavResult => ({ ok: !!r?.ok, status: Number(r?.status) || 0 });
    const raw = new Map<string, any>();      // the calendars as tsdav wants them back
    return {
        calendars: () => run(async c => {
            const entry = clients.get(key);
            const kept = entry?.calendars && now() - entry.calendars.at < CALENDARS_TTL_MS ? entry.calendars : null;
            const [list, defaultPath] = kept ? [kept.list, kept.defaultPath] : await Promise.all([c.fetchCalendars(), defaultCalendarPath(c, serverUrl)]);
            if (!kept && entry) entry.calendars = { at: now(), list, defaultPath };
            raw.clear();
            for (const x of list) raw.set(x.url, x);
            return list.map((x: any): DavCalendar => ({
                url: x.url, name: typeof x.displayName === "string" && x.displayName.trim() ? x.displayName.trim() : "Calendar", components: x.components,
                // The server keeps a calendar's zone as a whole VTIMEZONE; its name is what is wanted.
                timeZone: (/^TZID:(.+)$/m.exec(typeof x.timezone === "string" ? x.timezone : "")?.[1] || "").trim() || undefined,
                // The default is named on another host than the calendars are served from: the path is what they share.
                ...(defaultPath && pathOf(x.url) === defaultPath ? { isDefault: true } : {}),
                ...(/shared/i.test(JSON.stringify(x.resourcetype ?? "")) ? { shared: true } : {}),
            }));
        }),
        objects: (calendar, range) => run(async c => (await c.fetchCalendarObjects({ calendar: raw.get(calendar.url) || { url: calendar.url }, timeRange: range }))
            .filter((o: any) => typeof o?.data === "string" && o.data.includes("BEGIN:VEVENT")).map((o: any): DavObject => ({ url: o.url, etag: o.etag, data: o.data }))),
        object: (calendar, url) => run(async c => {
            // An event that is gone is an answer, not a failure: some servers
            // say so with an empty list, some with a 404 for the whole query.
            const got = await c.fetchCalendarObjects({ calendar: raw.get(calendar.url) || { url: calendar.url }, objectUrls: [url] })
                .catch((e: any) => { if (/\b404\b/.test(String(e?.message || e))) return [] as any[]; throw e; });
            const o: any = got.find((x: any) => typeof x?.data === "string" && x.data.includes("BEGIN:VEVENT"));
            return o ? { url: o.url, etag: o.etag, data: o.data } : null;
        }),
        create: (calendar, filename, ics) => run(async c => result(await c.createCalendarObject({ calendar: raw.get(calendar.url) || { url: calendar.url }, filename, iCalString: ics }))),
        update: (object) => run(async c => result(await c.updateCalendarObject({ calendarObject: { url: object.url, etag: object.etag, data: object.data } }))),
        remove: (object) => run(async c => result(await c.deleteCalendarObject({ calendarObject: { url: object.url, etag: object.etag } }))),
    };
}

/** Does Apple take this login? The calendar names when it does. Throws AppleError(401) when it refuses. */
export async function signIn(login: AppleLogin, serverUrl: string = ICLOUD_CALDAV): Promise<string[]> {
    return (await icloudDav(login, serverUrl).calendars()).map(c => c.name);
}

export default { icloudDav, signIn, normalizePassword, looksLikeAppPassword, ICLOUD_CALDAV };
