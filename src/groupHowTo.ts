// What a group reply carries always, and what it asks for.
//
// The group prompt grew from 14 KB to 50 KB in four months, and with 49 tools
// every reply sent 23,000 tokens before the first word of the chat: $0.08-0.16
// a reply (2026-12-27). Most replies need none of it. So the prompt keeps what
// decides EVERY reply (speak or not, tone, how to read the chat), and the rest
// sits behind one tool: how_do_i(topics) answers with that topic's
// instructions and switches its tools on, in the same reply.
//
// The tools of a topic arrive as an `additional_tools` input item and not in
// `tools`: `tools` comes first in what the prompt cache matches, so changing
// it would bill the whole prompt again.
//
// BASE_MAX_CHARS and TOOLS_MAX_CHARS are budgets, checked by tests/groupHowTo.test.mjs. A new rule
// for one kind of request goes in prompts/group-how/, not in group-reply.txt.
import p from "./prompts.js";

export const BASE_MAX_CHARS = 15_000;
/** The same for the tools every reply carries, as JSON. */
export const TOOLS_MAX_CHARS = 10_000;

/** when: the line the model picks a topic by. tools: what the topic switches on. */
export type Topics = Record<string, { when: string; tools: string[] }>;
export const TOPICS: Topics = {
    reminders: { when: "set, repeat, change, list or cancel a reminder; \"remind us\", \"amintește-ne\", \"keep an eye on\"", tools: ["create_reminder", "list_reminders", "search_reminders", "update_reminder", "delete_reminder", "create_recurring_reminder"] },
    lists: { when: "tasks, a running tracker of statuses (who was contacted, who paid), where an entry stands, what is saved, forgetting it", tools: ["create_action_item", "list_action_items", "search_action_items", "update_action_item", "delete_action_item", "list_memories", "delete_memory"] },
    polls: { when: "make a poll, its votes, helping them pick a date", tools: ["create_poll", "list_polls", "search_polls", "update_poll", "delete_poll", "get_poll_results"] },
    money: { when: "someone paid, lent or paid back, who owes whom, splitting a bill, the tab", tools: ["record_expense", "record_settlement", "get_balances", "list_expenses", "convert_balances", "delete_expense", "split_bill"] },
    pictures: { when: "draw or generate a picture, change one they sent", tools: ["generate_image", "edit_image"] },
    files: { when: "what is in a file nobody has read, posting a file from here again", tools: ["read_group_file", "resend_group_file"] },
    sheets: { when: "gathering or summarising a list from several people (who brings what, who is coming, what to buy), sign-ups; Excel; changing, pinning or keeping up to date anything under [This group's sheets]", tools: ["create_sheet", "read_sheet", "update_sheet", "share_sheet"] },
    services: { when: "connect, use, list or disconnect an outside service (Trello, a calendar, email, an MCP), a lapsed login", tools: ["start_mcp_setup", "list_mcp_connectors", "remove_mcp_connector"] },
    places: { when: "a restaurant or venue: phone, address, hours, what it offers", tools: ["get_place_info"] },
    posts: { when: "something YOU would post on a schedule (every morning, every Monday), or what is scheduled here", tools: ["list_scheduled_posts"] },
    about_me: { when: "who you are, what you can do, how you are made, what you see and keep, giving you personal data, documents or ID photos, someone uneasy about an AI here", tools: [] },
};

/** The last thing read before the message itself. With it only at the top, the
 *  small model answered an English question in Romanian, the language of the
 *  examples (replays, 2026-12-27). */
export const LANGUAGE_LINE = "\n\n[Language] Write in the language of the message just below. A house rule about language wins over this.";

const nameOf = (t: any): string => String(t?.name || "");

/** What this deployment can offer: a topic with tools, none of which exist here, is left out. */
export function available(all: any[], topics: Topics = TOPICS): string[] {
    const have = new Set(all.map(nameOf));
    return Object.keys(topics).filter(k => !topics[k].tools.length || topics[k].tools.some(t => have.has(t)));
}

/** The {{topics}} lines of the prompt. */
export const menu = (all: any[], topics: Topics = TOPICS): string => available(all, topics).map(k => `- \`${k}\`: ${topics[k].when}`).join("\n");

export const howToTool = (all: any[], topics: Topics = TOPICS): any => ({
    type: "function",
    name: "how_do_i",
    description: "Get the instructions and the tools for one or more topics. Call it before doing or answering anything the topics cover; the tools become usable in this same reply.",
    parameters: {
        type: "object",
        properties: { topics: { type: "array", items: { type: "string", enum: available(all, topics) }, minItems: 1 } },
        required: ["topics"],
        additionalProperties: false,
    },
    strict: false,
});

/** The tools every reply carries: all that no topic claims, and how_do_i. */
export function always(all: any[], topics: Topics = TOPICS): any[] {
    const behind = new Set(Object.values(topics).flatMap(t => t.tools));
    return [...all.filter(t => !behind.has(nameOf(t))), howToTool(all, topics)];
}

/** One reply's asking: what it has been given so far, and the tools waiting to go out with the next round. */
export class HowTo {
    private given = new Set<string>();
    private waiting: any[] = [];
    /** `dir`: where the topics' texts are, under prompts/. */
    constructor(private all: any[], private vars: Record<string, string> = {}, private topics: Topics = TOPICS, private dir = "group-how") {}

    ask(topics: unknown): any {
        const can = available(this.all, this.topics);
        const asked = [...new Set((Array.isArray(topics) ? topics : [topics]).map(String))];
        const known = asked.filter(t => can.includes(t));
        if (!known.length) return { error: `No such topic. The topics are: ${can.join(", ")}.` };
        const fresh = known.filter(t => !this.given.has(t));
        if (!fresh.length) return { already_given: known, note: "You have these instructions and tools already, above. Use them now." };
        const out: Record<string, string> = {};
        for (const t of fresh) {
            this.given.add(t);
            out[t] = p.loadPrompt(`${this.dir}/${t}`, this.vars).trim();
            this.waiting.push(...this.all.filter(x => this.topics[t].tools.includes(nameOf(x))));
        }
        return { instructions: out, note: "The tools named here are ready. Do what was asked now, in this same reply." };
    }

    /** The input item that switches the asked-for tools on; to be sent after the call's output, once. */
    items(): any[] {
        if (!this.waiting.length) return [];
        const tools = this.waiting;
        this.waiting = [];
        return [{ type: "additional_tools", role: "developer", tools }];
    }
}

export default { TOPICS, BASE_MAX_CHARS, TOOLS_MAX_CHARS, available, menu, LANGUAGE_LINE, howToTool, always, HowTo };
