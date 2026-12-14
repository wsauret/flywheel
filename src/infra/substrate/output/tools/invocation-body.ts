import { dump } from "js-yaml";
import { isRecord } from "../../../guards/record.js";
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

/** Headers for unknown tools can select any scalar argument. Apply the same
 *  privacy policy there as in the expanded body, before choosing a summary. */
export function visibleInput(input: ToolInput): ToolInput {
  return Object.fromEntries(Object.entries(input).flatMap(([key, value]) => {
    const field = redactSecrets(sanitizePresentationText(key));
    if (INTERNAL_ID.test(field)) return [];
    return [[field, SENSITIVE_FIELD.test(field) ? SECRET_REPLACEMENT : safeValue(value)]];
  }));
}

function safeValue(value: ToolInput[string]): string | number | boolean | null | ToolInput | unknown[] {
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map(safeValue);
  if (isRecord(value)) return visibleInput(value);
  return typeof value === "number" || typeof value === "boolean" ? value : null;
}

/** Build a disclosure only from the submitted input, never the result or
 *  recovery metadata. An explicit renderer owns even an empty presentation. */
export function invocationBodyField(display: ToolDisplay, input: ToolInput | undefined): Pick<ToolEntry, "invocationBody"> {
  if (!input) return {};
  if (display.invocationBody) {
    const body = display.invocationBody(input);
    return body ? { invocationBody: { ...body, content: safeText(body.content) } } : {};
  }
  if (!ordinaryToolRow(display)) return {};
  const fields = visibleInput(input);
  if (!Object.keys(fields).length) return {};
  const content = dump(fields, { lineWidth: -1 }).replace(/\n$/, "");
  return { invocationBody: { content, filetype: "yaml", presentation: "disclosure" } };
}
