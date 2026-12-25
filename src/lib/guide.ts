import "server-only";
import agentGuide from "../content/agent.md" with { type: "text" };
import index from "../content/llms.txt" with { type: "text" };
import { serviceOrigin } from "./config";

// The guides tell agents where to send their token, so each copy of Relay
// names its own address in place of this.
const ORIGIN = "{{RELAY_ORIGIN}}";
const fill = (source: string, headers: Headers) =>
  source
    // The note to whoever edits the file.
    .replace(/^<!--.*-->\n+/, "")
    .replaceAll(ORIGIN, () => serviceOrigin(headers));

/** The guide for agents, served at /agent.md and shown at /agent. */
export const agentGuideFor = (headers: Headers) => fill(agentGuide, headers);
/** The short index at /llms.txt. */
export const indexFor = (headers: Headers) => fill(index, headers);
