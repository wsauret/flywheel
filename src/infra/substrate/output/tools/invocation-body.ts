import { redactSecrets, SECRET_REPLACEMENT } from "../../../redact-secrets.js";
import type { ToolEntry } from "../../events/output-blocks.js";
import { sanitizeExternalText, sanitizePresentationText } from "../control-characters.js";
import type { ToolInput } from "./detail-helpers.js";
import type { ToolDisplay } from "./types.js";

/** A display that owns a separate view also owns which parts of the call it shows. */
export function ordinaryToolRow(display: ToolDisplay): boolean {
  return !display.extractDiff && !display.standaloneHandler && !display.rendersAsAgentBlock && !display.targetSession;
}

const SENSITIVE_FIELD = /password|passwd|token|authorization|cookie|api[-_]?key|secret|private[-_]?key|credential/i;
const INTERNAL_ID = /^(?:session|process|tool_?use|recorded_?fact|preparation|confirmation)_?id$/i;

function safeText(text: string): string {
  return redactSecrets(sanitizeExternalText(text));
}

/** Headers for unknown tools can select any scalar argument. Drop other
 *  fields before choosing a summary. */
export function visibleInput(input: ToolInput): ToolInput {
  return Object.fromEntries(Object.entries(input).flatMap(([key, value]) => {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
    const field = redactSecrets(sanitizePresentationText(key));
    if (INTERNAL_ID.test(field)) return [];
    return [[field, SENSITIVE_FIELD.test(field) ? SECRET_REPLACEMENT : typeof value === "string" ? safeText(value) : value]];
  }));
}

/** Only a tool that carries authored text selects a disclosure. */
export function authoredText(content: string | undefined) {
  return content ? { content, filetype: "text", presentation: "disclosure" as const } : undefined;
}

/** Keep raw arguments out of the transcript, including for unfamiliar tools. */
export function invocationBodyField(display: ToolDisplay, input: ToolInput | undefined): Pick<ToolEntry, "invocationBody"> {
  const body = input && display.invocationBody?.(input);
  return body ? { invocationBody: { ...body, content: safeText(body.content) } } : {};
}
