// A stub model for a reply has to do what the real one does: most tools
// are behind how_do_i (src/groupHowTo.ts, src/dmHowTo.ts), so it asks for the topic first.
import { TOPICS as GROUP } from "../../dist/groupHowTo.js";
import { TOPICS as PRIVATE } from "../../dist/dmHowTo.js";

/** The tools a request offers: the ones always sent, and the ones a topic switched on. */
export const offered = q => [
  ...(q?.tools || []),
  ...(Array.isArray(q?.input) ? q.input : []).filter(i => i.type === "additional_tools").flatMap(i => i.tools || []),
].map(t => t.name);

/** What the stub calls next to use `tool`: the tool itself when it is on offer,
 *  how_do_i when only its topic is, null when neither is. */
export function nextCall(q, tool, args) {
  if (offered(q).includes(tool)) return { name: tool, arguments: JSON.stringify(args) };
  const topics = (q?.tools || []).find(t => t.name === "how_do_i")?.parameters.properties.topics.items.enum || [];
  const topic = topics.find(t => [GROUP, PRIVATE].some(set => set[t]?.tools.includes(tool)));
  return topic ? { name: "how_do_i", arguments: JSON.stringify({ topics: [topic] }) } : null;
}
