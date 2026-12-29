// The private chat's side of how_do_i (groupHowTo.ts explains the design): what
// every 1:1 reply carries, and the topics it asks for. The prompt had grown
// from 13 KB to 67 KB, and a reply cost about $0.013 (2026-12-27).
//
// A new rule for one kind of request goes in prompts/dm-how/, not in dm.txt.
import p from "./prompts.js";
import groupHowTo, { Topics } from "./groupHowTo.js";

export const BASE_MAX_CHARS = 17_000;
/** The tools every reply carries, as JSON; connected services not included. */
export const TOOLS_MAX_CHARS = 8_000;

export const TOPICS: Topics = {
    reminders: { when: "\"call me\", \"sună-mă\" (now or at a time: you CAN ring them); set, change, list or cancel a reminder (also from a timetable, a picture, a forwarded ask); whether one was set", tools: ["set_reminder", "list_my_reminders", "cancel_my_reminder", "call_me_now"] },
    groups: { when: "an invite link (chat.whatsapp.com/…), adding you to a group, who is in a group, what was said there, how you behave or swear there, a group's daily limit or payment", tools: ["join_group", "list_group_members", "catch_up_on_group", "set_group_rule", "set_group_no_filter"] },
    sheets: { when: "add, change, remove or check something in a group's sheet, also called the Excel, the table or the list (\"put what I'm bringing in the Excel\"). You keep it yourself: no computer and no login of theirs is needed. When it is about something they said in the group (\"what I proposed\"), ask for `groups` in the same call", tools: ["read_group_sheet", "update_group_sheet"] },
    posting: { when: "say or ask something in one of their groups, a poll, anything posted on a schedule and changing it, public holidays; reposting, unsigning or anonymity of what you posted", tools: ["send_message_now", "send_poll_now", "create_scheduled_task", "list_scheduled_tasks", "update_scheduled_task", "run_scheduled_task_now", "delete_scheduled_task", "public_holidays"] },
    services: { when: "connect, list or disconnect their email, calendar (Google, Outlook, Apple, iPhone) or any other service; disconnect their computer; a question about their mail or calendar when none is connected here; a lapsed login; a key or password pasted here", tools: ["add_mcp_connector", "list_mcp_connectors", "remove_mcp_connector"] },
    mail: { when: "write, send or answer an email, what an email asks for, what is in a file attached to one, putting something in their calendar or inviting someone", tools: ["send_email", "reply_to_email", "read_email_attachment", "send_email_attachment"] },
    payments: { when: "anything about an invoice, a bill, a payment or its proof, and the sender's reply about one; ask for it together with `mail`", tools: [] },
    contacts: { when: "someone's number, address or who they are (\"my wife\", \"the plumber\"), keeping or deleting a contact, a shared contact card", tools: ["save_contact", "find_contacts", "delete_contact"] },
    pictures: { when: "draw, make or generate a picture; change the last one in this chat, theirs or yours. No computer needed", tools: ["generate_image", "edit_image"] },
    places: { when: "a restaurant or venue: phone, address, hours, what it offers", tools: ["get_place_info"] },
    business_call: { when: "phone a business for them, to book or ask (ringing THEM is `reminders`)", tools: ["call_business"] },
    follow: { when: "\"keep me posted\", track a parcel, an order or a refund, watch something; their answer about a plan your check-ins asked about; stop or start your check-ins", tools: ["follow_for_them", "track_plan", "set_check_ins"] },
    computer: { when: "something that needs their own computer or their logged-in browser, and none is connected; pairing one", tools: ["connect_computer"] },
    come_back: { when: "they mention something real worth asking about later, once: an interview on Tuesday, a film tonight", tools: ["check_back_later"] },
    about_me: { when: "who you are, what you can do, how you are made, what you keep and who sees it, having a bot like you, a message for your creator", tools: ["contact_creator"] },
};

export const menu = (all: any[]): string => groupHowTo.menu(all, TOPICS);
export const always = (all: any[]): any[] => groupHowTo.always(all, TOPICS);
export const asking = (all: any[], vars: Record<string, string>) => new groupHowTo.HowTo(all, vars, TOPICS, "dm-how");

/** The {{howto}} block. On a phone call nothing is asked for: a round more is a
 *  second of silence, so every topic is there from the start, with every tool. */
export function block(all: any[], vars: Record<string, string>, onCall = false): string {
    if (!onCall) return p.loadPrompt("dm-topics", { topics: menu(all) }).trim();
    return "🧰 WHAT YOU CAN DO\n\n" + groupHowTo.available(all, TOPICS).map(k => p.loadPrompt(`dm-how/${k}`, vars).trim()).join("\n\n");
}

export default { TOPICS, BASE_MAX_CHARS, TOOLS_MAX_CHARS, menu, always, asking, block };
