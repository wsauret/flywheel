import type { ToolEntry } from "../../events/output-blocks.js";

interface NestedExecuteInput {
  readonly [key: string]: unknown;
}

/** Only namespaced external tools need a generic input summary. Native calls
 *  keep their normal file paths, edit details and shell summaries. */
export function nestedExecutePresentation(name: string, input: NestedExecuteInput | undefined): ToolEntry["presentation"] | undefined {
  if (!name.includes(".")) return undefined;
  const details = input
    ? Object.entries(input)
      .filter((entry): entry is [string, string | number | boolean] => {
        const value = entry[1];
        return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
      })
      .map(([key, value]) => `${key}=${String(value)}`)
    : [];
  return { name, detail: details.length > 0 ? `[${details.join(", ")}]` : "" };
}
