// Copied from upstream codemode `source.ts` (MIT), credited in THIRD-PARTY-NOTICES.md. Flywheel edits: the
// provider grammar lives with the `code` tool's wire presentation, so this file holds only the parser and
// exports only it and the prefix; the record guard and a set of supported keys avoid casts; `background` is a supported
// field. The host applies its own ceilings.
import { isRecord } from "../../../../infra/guards/record.js"

/**
 * Codemode source format: JavaScript, optionally preceded by one options line.
 *
 * ```js
 * // @options: {"max_output_tokens": 2000, "timeout_ms": 30000}
 * const files = await tools.list({ path: "." });
 * text(files);
 * ```
 */

export const CODEMODE_OPTIONS_PREFIX = "// @options:";

const SUPPORTED_FIELDS = new Set(["max_output_tokens", "timeout_ms", "background"]);
const SUPPORTED_FIELDS_TEXT = "`max_output_tokens`, `timeout_ms` and `background`";
/** Largest delay `setTimeout` supports, which bounds `timeout_ms`. */
const MAX_TIMEOUT_MS = 2_147_483_647;

interface CodemodeSourceOptions {
  /** Token budget for the script's output. */
  maxOutputTokens?: number;
  /** Hard deadline for the whole script in milliseconds, including tool calls. */
  timeoutMs?: number;
  /** Whether the script starts in the background. */
  background?: boolean;
}

interface ParsedCodemodeSource {
  /** The script with the options line replaced by an empty line, so line numbers are unchanged. */
  code: string;
  options: CodemodeSourceOptions;
}

class CodemodeSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodemodeSourceError";
  }
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOptions(directive: string): CodemodeSourceOptions {
  if (directive === "") {
    throw new CodemodeSourceError(`@options must be a JSON object with supported fields ${SUPPORTED_FIELDS_TEXT}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(directive);
  } catch (error) {
    throw new CodemodeSourceError(
      `@options must be valid JSON with supported fields ${SUPPORTED_FIELDS_TEXT}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(value)) {
    throw new CodemodeSourceError(`@options must be a JSON object with supported fields ${SUPPORTED_FIELDS_TEXT}`);
  }
  for (const key of Object.keys(value)) {
    if (!SUPPORTED_FIELDS.has(key)) {
      throw new CodemodeSourceError(`@options only supports ${SUPPORTED_FIELDS_TEXT}; got \`${key}\``);
    }
  }
  const options: CodemodeSourceOptions = {};
  const { max_output_tokens, timeout_ms, background } = value;
  if (max_output_tokens !== undefined) {
    if (!isSafeInteger(max_output_tokens)) {
      throw new CodemodeSourceError("@options field `max_output_tokens` must be a non-negative safe integer");
    }
    options.maxOutputTokens = max_output_tokens;
  }
  if (timeout_ms !== undefined) {
    if (!isSafeInteger(timeout_ms) || timeout_ms === 0 || timeout_ms > MAX_TIMEOUT_MS) {
      throw new CodemodeSourceError(
        `@options field \`timeout_ms\` must be a positive integer up to ${MAX_TIMEOUT_MS}`,
      );
    }
    options.timeoutMs = timeout_ms;
  }
  if (background !== undefined) {
    if (typeof background !== "boolean") throw new CodemodeSourceError("@options field `background` must be true or false");
    options.background = background;
  }
  return options;
}

/**
 * Split an optional first-line `// @options: {...}` from the script. Throws
 * {@link CodemodeSourceError} for empty input, invalid options, and an options line that is not the
 * first line, which would otherwise be ignored without notice.
 */
export function parseCodemodeSource(input: string): ParsedCodemodeSource {
  if (input.trim() === "") {
    throw new CodemodeSourceError(
      'Expected JavaScript source text (non-empty). Provide JS only, optionally with a first line `// @options: {"max_output_tokens": 1000}`.',
    );
  }
  const lines = input.split("\n");
  const misplaced = lines.findIndex(
    (line, index) => index > 0 && line.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX),
  );
  if (misplaced !== -1) {
    throw new CodemodeSourceError(
      `The ${CODEMODE_OPTIONS_PREFIX} line must be the first line of the input; found one on line ${misplaced + 1}`,
    );
  }
  const newline = input.indexOf("\n");
  // SAFETY: split always returns at least one element.
  const firstLine = lines[0]!.replace(/\r$/, "");
  const trimmed = firstLine.trimStart();
  if (!trimmed.startsWith(CODEMODE_OPTIONS_PREFIX)) return { code: input, options: {} };
  const code = newline === -1 ? "" : input.slice(newline);
  if (code.trim() === "") {
    throw new CodemodeSourceError("The @options line must be followed by JavaScript source on subsequent lines");
  }
  return { code, options: parseOptions(trimmed.slice(CODEMODE_OPTIONS_PREFIX.length).trim()) };
}
