import type { Field, FieldMap } from "./grammar.js";
import { mapQuoteValue } from "./evidence.js";

interface StoredOutput {
  readonly [key: string]: unknown;
}

/** Render a stored agent output for the context of a later agent.
 *
 *  The payload is shown as stored and never decoded again: the writer's
 *  boundary already validated it, and a payload that an older contract wrote
 *  must still reach the next agent whole. `### Summary` comes first, then the
 *  keys of `fields` (the writer's current contract, in its order), then every
 *  remaining key in stored order, so historical fields stay visible. Only a
 *  value at a `quote` field of `fields` renders as a quote: a value of the
 *  same shape anywhere else is data the agent wrote, shown verbatim.
 *  Compact rendering removes only JSON indentation in a bounded completion. */
export function renderAgentOutput(payload: StoredOutput, fields: FieldMap, json: "pretty" | "compact" = "pretty"): string {
  const keys = ["summary", ...Object.keys(fields), ...Object.keys(payload)].filter((key) => Object.hasOwn(payload, key) && payload[key] !== undefined);
  return [...new Set(keys)].map((key) => `### ${fieldHeading(key)}\n${renderValue(key, payload[key], Object.hasOwn(fields, key) ? fields[key] : undefined, json)}`).join("\n\n");
}

function fieldHeading(key: string): string {
  return key.split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function renderValue(key: string, value: unknown, field: Field | undefined, json: "pretty" | "compact"): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (isStringList(value)) return value.map((item) => `- ${item}`).join("\n");
  if (field?.type === "quote" && isQuote(value)) return renderQuote(value);
  if (key === "commands_run" && isCommandRunList(value)) return value.map(renderCommandRun).join("\n");
  // A nested unverified quote reads as one marked string in rendered JSON,
  // so a later agent cannot take its text for evidence.
  const marked = field === undefined ? value : mapQuoteValue(field, value, key, (quote) => isQuote(quote) && !quote.verified ? `UNVERIFIED (this quote ${String(quote.reason)}): ${quote.quote}` : quote);
  return ["```json", JSON.stringify(marked, null, json === "pretty" ? 2 : 0), "```"].join("\n");
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");
}

interface CommandRun {
  readonly command: string;
  readonly exitCode?: unknown;
  readonly cwd?: unknown;
  readonly changedAfter?: unknown;
  readonly observation?: unknown;
}

const LISTED_CHANGES = 5;

function isCommandRunList(value: unknown): value is readonly CommandRun[] {
  return Array.isArray(value) && value.length > 0
    && value.every((item) => typeof item === "object" && item !== null && "command" in item && typeof item.command === "string");
}

/** A record stored before the directory and later changes were recorded
 *  lacks both keys, and renders without them. */
function renderCommandRun(run: CommandRun): string {
  const cwd = typeof run.cwd === "string" ? ` in ${run.cwd}` : "";
  const exit = typeof run.exitCode === "number" ? ` (exit ${run.exitCode}${renderChangedAfter(run.changedAfter)})` : "";
  const observation = typeof run.observation === "string" ? `: ${run.observation}` : "";
  return `- \`${run.command}\`${cwd}${exit}${observation}`;
}

function renderChangedAfter(changedAfter: unknown): string {
  if (!isStringList(changedAfter)) return "";
  const more = changedAfter.length - LISTED_CHANGES;
  return `; files changed after this run: ${changedAfter.slice(0, LISTED_CHANGES).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

interface StoredQuote {
  readonly quote: string;
  readonly verified: boolean;
  readonly toolName?: unknown;
  readonly toolUseId?: unknown;
  readonly reason?: unknown;
}

function isQuote(value: unknown): value is StoredQuote {
  return typeof value === "object" && value !== null && "quote" in value && typeof value.quote === "string" && "verified" in value && typeof value.verified === "boolean";
}

/** A verified quote names the tool result that holds it; an unverified one
 *  says so before its text, so no later agent reads it as evidence. */
function renderQuote(value: StoredQuote): string {
  const text = value.quote.split("\n").map((line) => `> ${line}`).join("\n");
  return value.verified
    ? `${text}\n(occurs in the result of ${String(value.toolName)} call ${String(value.toolUseId)})`
    : `UNVERIFIED: this quote ${String(value.reason)}.\n${text}`;
}
