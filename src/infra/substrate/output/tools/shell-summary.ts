import { createPresentationTextSanitizer, sanitizePresentationText } from "../control-characters.js";
import { redactSecrets } from "../../../redact-secrets.js";

/** The most graphemes of a shell summary that a row, a notice, or a list
 *  shows. The agent is told to write at most 8 words, so only a summary that
 *  ignores that rule is cut. */
const MAX_SUMMARY_GRAPHEMES = 80;
/** The most UTF-16 units of a summary that are kept, so that a summary of
 *  combining marks stays bounded in bytes as well as in graphemes. Every
 *  grapheme of an ordinary summary fits. */
const MAX_SUMMARY_UNITS = 400;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cuts text at `max` UTF-16 units, never inside a surrogate pair. */
function cutUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** Sanitized text as a surface shows it: masked, then cut to its bounds with
 *  an ellipsis, or undefined when nothing visible remains. The mask runs
 *  before the cut, so a cut never keeps part of a credential that the whole
 *  text masks. */
function shown(sanitized: string): string | undefined {
  if (sanitized === "") return undefined;
  const masked = redactSecrets(sanitized);
  const bounded = cutUnits(masked, MAX_SUMMARY_UNITS - 1);
  const graphemes = Array.from(segmenter.segment(bounded), ({ segment }) => segment);
  if (graphemes.length > MAX_SUMMARY_GRAPHEMES) return `${graphemes.slice(0, MAX_SUMMARY_GRAPHEMES - 1).join("")}…`;
  return bounded.length < masked.length ? `${bounded}…` : bounded;
}

/** One line of text that names a row: escape sequences and controls removed,
 *  whitespace folded, recognized credentials masked, and cut to the bound of a
 *  summary. Undefined when it has no visible text. */
export function boundedHeadline(text: string): string | undefined {
  return shown(sanitizePresentationText(text));
}

/** The summary that an agent wrote for a shell call (PI-AGENT-158), as every
 *  surface shows it. Undefined when the value is not a string or has no visible text, so
 *  execution and display both accept a call without a usable summary and show
 *  its command (ARCH-TOOLS-063). */
export function normalizeShellSummary(value: unknown): string | undefined {
  return typeof value === "string" ? boundedHeadline(value) : undefined;
}

/** Keep the location in the headline, also when the agent supplied no usable summary. */
export function locatedShellSummary(summary: string | undefined, projectComputer: boolean): string | undefined {
  if (!projectComputer) return summary;
  return summary ? boundedHeadline(`Project computer: ${summary}`) : "Project computer";
}

/** The summary of one shell call while its input streams. Each piece is
 *  sanitized once, the kept text stops growing at a bound, and the shown
 *  value is computed again only when the summary changed, so a delta of the
 *  command costs nothing here. Once the input's `summary` field completes,
 *  `settle` makes the shown value `normalizeShellSummary` of that field, so a
 *  streamed row ends equal to the row that replay resolves. */
export function streamingShellSummary() {
  const sanitizer = createPresentationTextSanitizer();
  let text = "";
  let settled: { readonly value: unknown } | undefined;
  let current: string | undefined;
  let stale = false;
  return {
    push(piece: string): void {
      if (settled !== undefined || text.length >= MAX_SUMMARY_UNITS) return;
      text += sanitizer.push(piece);
      stale = true;
    },
    settle(value: unknown): void {
      if (settled !== undefined && settled.value === value) return;
      settled = { value };
      current = normalizeShellSummary(value);
      stale = false;
    },
    current(): string | undefined {
      if (stale) {
        current = shown(text);
        stale = false;
      }
      return current;
    },
  };
}
