import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { publicBaseUrl } from "./util.js";

// prompts/ lives at the repo root, one level up from the compiled dist/ dir.
const PROMPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts");

const cache = new Map<string, string>();

function read(name: string): string {
    if (!cache.has(name)) {
        cache.set(name, fs.readFileSync(path.join(PROMPTS_DIR, `${name}.txt`), "utf8"));
    }
    return cache.get(name)!;
}

// Load a prompt template and replace {{var}} placeholders with the given values.
// {{siteurl}} is always available without any caller passing it: several prompts
// point people at the marketing page, and that address moves with the deployment.
// A caller may still override it explicitly.
function loadPrompt(name: string, vars: Record<string, string> = {}): string {
    let text = read(name);
    // {{voice}} is available to every prompt without anyone passing it, the way
    // {{siteurl}} is. How Gepetel addresses people is one decision, not fifteen:
    // it used to be stated nowhere at all, so each prompt drifted on its own and
    // a puppet ended up saying "dumneavoastră" to someone whose autumn project
    // he had helped with. Prompts that write prose to a person interpolate it;
    // the classifiers (should-reply, pushback, follow-up-decide) have no need.
    for (const [k, v] of Object.entries({ siteurl: publicBaseUrl(), voice: read("voice"), ...vars })) {
        text = text.split(`{{${k}}}`).join(v ?? "");
    }
    return text;
}

/** The group gatekeeper's instructions. `strict`: he has talked a lot lately, so
 *  only something asked of him passes. Here, so replays read what the app does. */
function gatekeeper(strict = false): string {
    return loadPrompt("should-reply") + (strict ? `\n${loadPrompt("should-reply-busy").trim()}\n` : "");
}

export default { loadPrompt, gatekeeper };
