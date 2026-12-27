// The services connected to a private chat (their mail, a calendar, a CRM),
// attached to a reply only once the model opens one.
//
// Each brings a list of tools, sent whole with every request: a chat with six
// of them read 66,600 tokens to answer "salut" (2026-12-27). Unopened, it is
// their names in the prompt and one small tool.
//
// Why not OpenAI's own tool_search with defer_loading: tried the same day on
// gpt-6-luna. It found the calendar's tools and then called others, four times
// out of four: look_at_picture, search_memory, and once forget_about_them.
//
// An opened service goes into `tools` for the rest of the reply, like before,
// so everything that watches over connectors (mcpHealth.ts) still does.

export const OPEN_SERVICE_TOOL: any = {
    type: "function",
    name: "open_service",
    description: "Get the tools of one or more services connected to this chat (their mail, calendar, …), ready to use in this same reply. Call it before anything that reads from or changes one of them. The names are listed under [Connected services in THIS private chat].",
    parameters: {
        type: "object",
        properties: { names: { type: "array", items: { type: "string" }, minItems: 1, description: "The services' names, exactly as listed." } },
        required: ["names"],
        additionalProperties: false,
    },
    strict: false,
};

// Their own computer is seven small tools, and its rules (dm-computer.txt) name them: always there.
const alwaysOpen = (t: any) => t?.server_label === "computer";

export class Services {
    private opened = new Set<string>();
    constructor(private all: any[]) {}

    private get closed(): any[] { return this.all.filter(t => !alwaysOpen(t)); }
    private names(): string[] { return this.closed.map(t => String(t.server_label)); }

    /** What the first request carries: the computer, and the way to open the rest. */
    first(): any[] { return [...(this.closed.length ? [OPEN_SERVICE_TOOL] : []), ...this.all.filter(alwaysOpen)]; }

    /** Said after the list of what is connected. */
    line(): string {
        return this.closed.length ? ` To use one, call open_service with its name first: ${this.closed.map(t => `\`${t.server_label}\` (${String(t.server_description || t.server_label).split(" — ")[0]})`).join(", ")}.` : "";
    }

    /** What the model is told, and the connectors to add to the request's tools. */
    open(names: unknown): { result: any; add: any[] } {
        const asked = [...new Set((Array.isArray(names) ? names : [names]).map(String))];
        const known = this.closed.filter(t => asked.includes(String(t.server_label)));
        if (!known.length) return { result: { error: `Not a connected service. Connected here: ${this.names().join(", ") || "none"}.` }, add: [] };
        const add = known.filter(t => !this.opened.has(String(t.server_label)));
        for (const t of add) this.opened.add(String(t.server_label));
        return { result: { open: known.map(t => t.server_label), note: "Their tools are ready. Use them now, in this same reply, and answer with what they return." }, add };
    }
}

export default { OPEN_SERVICE_TOOL, Services };
