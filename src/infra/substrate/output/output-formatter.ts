import { sanitizeExternalText } from "./control-characters.js";
import { boundProviderDetail, classifyApiError } from "../../providers/llm/errors/provider-error-copy.js";
import type { LlmToolOutputPart } from "../../providers/llm/tool-output-part-schema.js";
import type { AgentFailureDisplay } from "../events/output-blocks.js";

/** The lines that lead a result to tell the agent how Flywheel read its call: `describeInputRepair` and each tool's own
 *  repairs write a `Note: ` line, and the path repairs write a bracketed one. */
const INPUT_NOTES = /^(?:(?:Note: .*|\[(?:Path '|Read symbol '|Search arguments were supplied to read;).*\])(?:\n|$))+/;

/** The failure that a result states after its notes about the input, which a person never reads as the failure
 *  (PI-INTERACTION-148). Text that holds nothing else stays, because then it is the failure. */
function withoutInputNotes(text: string): string {
  return text.replace(INPUT_NOTES, "") || text;
}

/** The first text part that states more than how the input was read. Dispatch leads a result of several parts with its
 *  notes as a part of their own. Sanitized here so every error display path (agent, row, standalone) gets
 *  clean text: failing commands are exactly when colored stderr shows up. */
export function extractErrorText(content: LlmToolOutputPart[] | undefined): string | undefined {
  const texts = (content ?? []).flatMap((part) => part.type === "text" ? [sanitizeExternalText(part.text)] : []);
  return texts.find((text) => text.replace(INPUT_NOTES, "") !== "") ?? texts[0];
}

/** Row summary for a blocked (wait-state) tool result: the message's first
 *  line, untruncated. */
export function blockedStatusLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}

/** An ownership refusal lists untyped work descriptions, including script
 *  source. Keep those directions in the model result, not the visible notice. */
export function blockedNotice(text: string): string {
  return text.startsWith("handoff blocked: owned background work ") ? blockedStatusLine(text) : text;
}

const RE_INPUT_VALIDATION = /^<tool_use_error>InputValidationError:\s*(.+?)<\/tool_use_error>$/s;
const RE_RUNTIME_INPUT_VALIDATION = /^[^\n]+ failed due to the following issues?:\n([\s\S]*?)\nThe tool was not executed\./i;
/** The problems, one per line, that a refusal of a call's input states. */
function invalidInputProblems(text: string): string | undefined {
  return text.match(RE_INPUT_VALIDATION)?.[1] ?? text.match(RE_RUNTIME_INPUT_VALIDATION)?.[1];
}
const RE_TOOL_USE_ERROR = /^<tool_use_error>(.+?)<\/tool_use_error>$/s;
const RE_NO_SUCH_TOOL = /^Error: No such tool available:\s*(.+)$/;
// Real dispatch messages whose actionable point is buried after a generic
// preamble, so first-sentence distillation would truncate away the part that matters.
const RE_UNKNOWN_TOOL = /^Unknown tool '([^']+)'/;
const RE_SENSITIVE_EDIT = /^Claude requested permissions to edit (.+?) which is a sensitive file/;
const RE_SENSITIVE_WRITE = /^Claude requested permissions to write to (.+?) which is a sensitive file/;
const RE_SENSITIVE_READ = /^Claude requested permissions to read from (.+?) which is a sensitive file/;
const RE_MEMORY_CAPACITY = /^(?:Memory at |Replacement would put memory at |After applying all \d+ operations, memory would be at )[\s\S]*?(?:exceed the limit by|over the limit by) ([\d,]+) chars/;

const DETAIL_MAX_LEN = 60;

// Distil arbitrary error text to a single user-facing headline. Errors lead with the
// salient fact and trail agent-directed remediation ("The runner exited…", "retry with a
// tighter scope", "Pick one of the registered agents…"), so the first sentence of the first
// non-empty line is the part worth showing. Redundant failure leads are dropped because the
// surrounding block already signals failure with its red text + label: the terse "<subject>
// failed:/error:/rejected:" forms, the natural-language "Failed to read '<path>':" form, and
// stacked leads ("Edit failed: Edit rejected: …") are peeled off iteratively. The leading errno
// code ("ENOENT: "), the trailing fs syscall clause (", open '<path>'"), and a trailing
// parenthetical ("(marked *)") are dropped too, leaving just the readable cause. The colon of a Windows drive ends no lead.
const LEAD_RE = /^.{0,48}?\b(?:failed|errored|error|rejected|denied)\b(?:\s*[:—]|[^:—]*?'[^']*'[^:—]*(?::(?![/\\])|—))\s*/i;
// The lead of a failed web operation, as the web tool writes it. Its row names the operation and its page, so only the
// reason is left to state, and the lead can hold a reference that no row shows (PI-INTERACTION-222). It goes before the
// sentence is cut, because a quoted query can hold a sentence end.
const WEB_LEAD_RE = /^Could not (?:search for|open|find|follow link) (?:"[^"]*"|[^"])+?: /;
// The directories before the last name of a path: of an absolute one, or of a relative one that ends in a file extension.
const DIRECTORIES = /(?<=^|[\s'"`(])(?:(?:~|[A-Za-z]:)?[/\\][^\s'"`<>():]*[/\\](?=[^\s'"`<>():/\\])|[^\s'"`<>():]+[/\\](?=[^\s'"`<>():/\\]*\.\w))/g;
function headline(text: string): string {
  const line = (text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "").replace(WEB_LEAD_RE, "");
  const boundary = line.search(/[.!?](?:\s|$)/);
  let sentence = (boundary >= 0 ? line.slice(0, boundary) : line).trim();
  for (let prev = ""; sentence !== prev; ) {
    prev = sentence;
    sentence = sentence.replace(LEAD_RE, "");
  }
  sentence = sentence
    .replace(/,\s*[a-z]+\s+'[^']*'\s*$/i, "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/^E[A-Z]+:\s*/, "")
    .replace(/:\s*$/, "")
    .trim();
  // The row names the file, so a line that is too long loses directories before it loses its reason.
  if (sentence.length > DETAIL_MAX_LEN) sentence = sentence.replace(DIRECTORIES, "");
  if (sentence.length <= DETAIL_MAX_LEN) return sentence;
  return `${sentence.slice(0, DETAIL_MAX_LEN - 1)}…`;
}

function capitalize(text: string): string {
  // charAt returns "" past the end, so no bounds assertion is needed.
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Produce the red cause text shown after a tool row's "<verb> <detail>" heading. The row
// already names the actor and the red color signals failure, so no "<tool> failed:" prefix is
// added — that would just restate the verb. Self-contained messages (unavailable tool, rejected
// sensitive path) keep their own framing; everything else is distilled to the bare cause.
export function launderToolError(text: string): string {
  let rawError = withoutInputNotes(text);
  if (rawError.trimStart().startsWith("{")) {
    try {
      const envelope: unknown = JSON.parse(rawError);
      if (typeof envelope !== "object" || envelope === null || !("error" in envelope) || typeof envelope.error !== "string" || !envelope.error.trim()) {
        return "Tool failed";
      }
      rawError = sanitizeExternalText(envelope.error);
    } catch {
      // External tool text can contain an incomplete JSON envelope.
      return "Tool failed";
    }
  }
  const capacity = rawError.match(RE_MEMORY_CAPACITY);
  if (capacity) return `Memory update exceeds the limit by ${capacity[1]} characters`;

  const invalidInput = invalidInputProblems(rawError);
  if (invalidInput !== undefined) return `Invalid input: ${headline(invalidInput)}`;

  let match = rawError.match(RE_NO_SUCH_TOOL);
  if (match) return `Tool not available: ${match[1]}`;

  match = rawError.match(RE_UNKNOWN_TOOL);
  if (match) return `Unknown tool '${match[1]}'`;

  match = rawError.match(RE_SENSITIVE_EDIT);
  if (match) return `Edit rejected: ${match[1]} is a protected file`;

  match = rawError.match(RE_SENSITIVE_WRITE);
  if (match) return `Write rejected: ${match[1]} is a protected file`;

  match = rawError.match(RE_SENSITIVE_READ);
  if (match) return `Read rejected: ${match[1]} is a protected file`;

  match = rawError.match(RE_TOOL_USE_ERROR);
  if (match?.[1] !== undefined) return capitalize(headline(match[1])) || "Failed";

  return capitalize(headline(rawError)) || "Failed";
}

/** The advice to the parent agent starts here, after the failure that a person sees. */
export const FAILED_ATTEMPT_TEXT = "The attempt failed; resume the child if its work is still needed.";
const SUBAGENT_PROVIDER_FAILURE = /^Subagent '[^']+'(?: \([^)]*\))? failed:\s*([\s\S]+)$/;
const TOKEN_BUDGET = /requested up to\s+(\d+)\s+tokens, but can only afford\s+(\d+)/i;
const CREDIT_URL = /https:\/\/[^\s]+\/settings\/credits/i;
const FORMATTED_API_FAILURE = /^(?:Authentication failed|Account confirmation required|Out of credits|Rate limited|Model not available|Model context limit|Provider rejected the request|Model request failed)\b/i;

/** User-facing failure content for a subagent transcript row. Provider failures
 * reuse the canonical provider classifier; generic dispatch failures keep their
 * concrete cause and receive one safe next step. */
export function formatAgentFailureDisplay(rawError: string): AgentFailureDisplay {
  const failure = withoutInputNotes(rawError);
  const providerMatch = failure.match(SUBAGENT_PROVIDER_FAILURE);
  const cause = providerMatch?.[1]?.split(FAILED_ATTEMPT_TEXT, 1)[0]?.trim() ?? failure;
  if (providerMatch && FORMATTED_API_FAILURE.test(cause)) {
    const copy = classifyApiError(cause);
    const tokenBudget = cause.match(TOKEN_BUDGET);
    if (copy.presentation === "provider.out_of_credits" && tokenBudget?.[1] !== undefined && tokenBudget[2] !== undefined) {
      const requested = Number(tokenBudget[1]).toLocaleString("en-US");
      const affordable = Number(tokenBudget[2]).toLocaleString("en-US");
      const provider = /openrouter/i.test(cause) ? "OpenRouter" : "The provider";
      const creditUrl = cause.match(CREDIT_URL)?.[0]?.replace(/[.,;]+$/, "");
      return {
        title: copy.title,
        message: `${provider} could not fund the requested ${requested}-token output limit.`,
        guidance: `Run /model to assign this subagent role to another model, or add ${provider === "OpenRouter" ? "OpenRouter" : "provider"} credits, then retry.`,
        detail: `The account can currently fund up to ${affordable} tokens.${creditUrl ? ` Add credits: ${creditUrl}` : ""}`,
        ...(copy.action ? { action: copy.action } : {}),
      };
    }
    return {
      title: copy.title,
      message: copy.message,
      guidance: copy.guidance ?? "Send a message to retry.",
      ...(copy.detail ? { detail: boundProviderDetail(copy.detail) } : {}),
      ...(copy.action ? { action: copy.action } : {}),
    };
  }

  const inputValidation = invalidInputProblems(cause);
  if (inputValidation !== undefined) {
    return {
      title: "Subagent failed",
      message: `Invalid input: ${inputValidation.split("\n").join("; ")}`,
      guidance: "Correct the tool input and retry.",
    };
  }

  return {
    title: "Subagent failed",
    message: launderToolError(cause),
    guidance: "Send a message to retry.",
  };
}

/** Prefer complete producer-authored presentation, but never let incomplete
 * presentation metadata hide the canonical raw failure evidence. */
export function resolveAgentFailureDisplay(
  rawError: string,
  structured: AgentFailureDisplay | undefined,
): AgentFailureDisplay {
  if (
    structured
    && structured.title.trim().length > 0
    && structured.message.trim().length > 0
    && structured.guidance.trim().length > 0
  ) {
    return structured;
  }
  return formatAgentFailureDisplay(rawError);
}

