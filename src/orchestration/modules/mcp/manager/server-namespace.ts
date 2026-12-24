import { MCP_DESCRIPTION_LIMIT } from "../../../../protocol/modules/mcp.js";
import type { CodeNamespace } from "../../../module-contract/module-seams.js";
import type { McpServerText } from "../connection.js";

const FALLBACK = "external tools";
const LIMITED = new RegExp(`^.{0,${MCP_DESCRIPTION_LIMIT}}`, "su");

/** `text` as one bounded line that cannot forge another line or a tag of the system prompt (ARCH-BOUNDARIES-017):
 *  each run of control and format characters, white space and angle brackets becomes one space. */
function oneLine(text = ""): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Cs}\s<>]+/gu, " ").trim();
  return LIMITED.exec(line)?.[0].trimEnd() ?? "";
}

/** The namespace of one server's tools. Its line is the first of these that has text: the person's description, the
 *  server's description, the server's title when it is not the name, and a fallback, so every namespace has a line. */
export function serverNamespace(name: string, configured: string | undefined, said: McpServerText = {}): CodeNamespace {
  const title = oneLine(said.title);
  const lines = [oneLine(configured), oneLine(said.description), title === name ? "" : title];
  return { name, description: lines.find((line) => line !== "") ?? FALLBACK, ...(said.instructions === undefined ? {} : { instructions: said.instructions }) };
}
