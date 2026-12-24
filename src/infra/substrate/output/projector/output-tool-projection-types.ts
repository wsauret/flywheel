import type { ToolEntry } from "../../events/output-blocks.js";
import type { JsonFields } from "../tools/json-field.js";

/** A tool whose row is in the block tree, addressed by where it landed. */
export type PlacedTool =
  | { kind: "agent"; agentId: string; spawnedAt: number; toolName: string }
  /** `input` is the call's complete input, from which the row is named again when the result states its target. It is
   *  absent while the input streams, and on a row that history seeded. `script` is the call of the script that made
   *  this call. */
  | { kind: "standalone"; toolName: string; streamsInput: boolean; input?: JsonFields; script?: string };

export interface PendingToolInfo {
  name: string;
  timestamp: number;
  renderLayout: "subagent" | "standalone-mutation" | "row";
  runCategoryOverride?: "execute";
  presentationOverride?: ToolEntry["presentation"];
  /** The call of the script that made this call. */
  script?: string;
}
