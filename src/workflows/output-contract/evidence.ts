import { Schema } from "effect";
import { isRecord, type UnknownRecord } from "../../infra/guards/record.js";
import { quotePaths, type Field, type FieldMap } from "./grammar.js";
import { recordedCommandRunKeys, type RecordedCommandRunKey } from "./envelope.js";
import type { OutputIssue } from "./paths.js";
import { isOneOf } from "../../infra/guards/is-one-of.js";

/** The evidence of an agent output: its command-run citations and its
 *  quotes of tool results.
 *
 *  `commands_run` exists only at the top level of the envelope, so every
 *  citation function here reads and writes that one key and takes no path
 *  parameter. */

/** One tool call of the worker conversation. `exitCode` is present only for a
 *  shell command call that completed in the foreground, which is the only
 *  kind of call an agent output can cite. `cwd` is the absolute directory
 *  that a shell call named. `changedAfter` names each file that changed in
 *  the agent's session after the call's result, in order; it is empty for a
 *  call with no exit code. */
export interface CommandEvidence {
  readonly toolUseId: string;
  readonly command: string | undefined;
  readonly cwd: string | undefined;
  readonly exitCode: number | undefined;
  readonly changedAfter: readonly string[];
  readonly executionMode: "foreground" | "background";
}

export type ReadCommandEvidence = () => Promise<readonly CommandEvidence[]>;

const commandRunAliases = [["tool_use_id", "toolUseId"], ["cmd", "command"], ["exit_code", "exitCode"], ["note", "observation"]] as const;

/** Canonicalize LLM alias keys on command-run records at the boundary, so
 *  resolution, the check, and every stored output speak one shape. The
 *  canonical key wins when both are present; other keys stay for the strict
 *  decode to reject. */
export function canonicalizeCommandRuns(payload: UnknownRecord): UnknownRecord {
  if (!Array.isArray(payload.commands_run)) return payload;
  const canonicalRecord = (record: UnknownRecord): UnknownRecord => {
    const canonical: UnknownRecord = {};
    for (const [key, item] of Object.entries(record)) {
      const alias = commandRunAliases.find(([from]) => from === key);
      if (!alias) canonical[key] = item;
      else if (record[alias[1]] === undefined) canonical[alias[1]] = item;
    }
    return canonical;
  };
  return { ...payload, commands_run: payload.commands_run.map((entry: unknown) => (isRecord(entry) ? canonicalRecord(entry) : entry)) };
}

/** One repair that resolution made to the cited runs. `index` is the
 *  record's position in the list that the model sent. */
export type CommandRunRepair =
  | { readonly kind: "ignored_field"; readonly index: number; readonly field: RecordedCommandRunKey }
  | { readonly kind: "repeated_citation"; readonly index: number; readonly toolUseId: string; readonly first: number }
  | { readonly kind: "dropped_citation"; readonly index: number; readonly toolUseId: string };

export interface ResolvedCommandRuns {
  readonly payload: UnknownRecord;
  readonly repairs: readonly CommandRunRepair[];
}

/** What the ledger records for one completed foreground shell call. */
interface RecordedRun {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly changedAfter: readonly string[];
}

function recordedRun(entry: CommandEvidence): readonly (readonly [string, RecordedRun])[] {
  const { toolUseId, command, cwd, exitCode, changedAfter, executionMode } = entry;
  return executionMode === "foreground" && command !== undefined && cwd !== undefined && exitCode !== undefined
    ? [[toolUseId, { command, cwd, exitCode, changedAfter }]]
    : [];
}

/** Resolve each cited record against the durable execution ledger, so the
 *  stored record states only what ran. The model cites a call by its
 *  `toolUseId`; the ledger supplies `command`, `cwd`, `exitCode`, and
 *  `changedAfter`, and a value the model sent for any of them is ignored. A citation that names no completed
 *  foreground shell call of this conversation is left out. A second citation
 *  of the same call is left out too, so the first record and its observation
 *  stand for the call. Each change is a repair that the handoff reports. A
 *  record that is not an object or has no string `toolUseId` stays for the
 *  strict decode to reject. The ledger is read only when some record cites a
 *  call. */
export async function resolveCommandRuns(payload: UnknownRecord, readCommandEvidence: ReadCommandEvidence): Promise<ResolvedCommandRuns> {
  const records: readonly unknown[] = Array.isArray(payload.commands_run) ? payload.commands_run : [];
  if (!records.some((entry) => isRecord(entry) && typeof entry.toolUseId === "string")) return { payload, repairs: [] };
  const recorded = new Map((await readCommandEvidence()).flatMap(recordedRun));
  const repairs: CommandRunRepair[] = [];
  const firstCitation = new Map<string, number>();
  const resolved = records.flatMap((entry, index) => {
    if (!isRecord(entry) || typeof entry.toolUseId !== "string") return [entry];
    const toolUseId = entry.toolUseId;
    const run = recorded.get(toolUseId);
    const first = firstCitation.get(toolUseId);
    if (!run) {
      repairs.push({ kind: "dropped_citation", index, toolUseId });
      return [];
    }
    if (first !== undefined) {
      repairs.push({ kind: "repeated_citation", index, toolUseId, first });
      return [];
    }
    firstCitation.set(toolUseId, index);
    for (const field of recordedCommandRunKeys) {
      if (entry[field] !== undefined) repairs.push({ kind: "ignored_field", index, field });
    }
    return [{ ...entry, ...run }];
  });
  return { payload: { ...payload, commands_run: resolved }, repairs };
}

/** The one-line note that tells the model how the handoff read its citations. */
export function describeCommandRunRepair(repair: CommandRunRepair): string {
  switch (repair.kind) {
    case "ignored_field":
      return `Note: \`commands_run.${repair.index}.${repair.field}\` was ignored; the runtime records it from the cited call.`;
    case "repeated_citation":
      return `Note: \`commands_run.${repair.index}\` cited \`${repair.toolUseId}\` again, so it was left out; \`commands_run.${repair.first}\` keeps its observation.`;
    case "dropped_citation":
      return `Note: \`commands_run.${repair.index}\` cited \`${repair.toolUseId}\`, which is not a completed foreground shell command call of this attempt, so it was left out.`;
  }
}

/** True when `path` names a key of a command-run record that resolution
 *  records from the ledger. The model never sends these keys, so a decode
 *  issue there would tell it to type what the runtime records. A record that
 *  still lacks them has a citation problem, which its own issues report. */
export function isRecordedCommandRunPath(path: readonly (string | number)[]): boolean {
  const [list, index, field] = path;
  return path.length === 3 && list === "commands_run" && typeof index === "number" && isOneOf(recordedCommandRunKeys, field);
}

function eligibleCallsHint(evidence: readonly CommandEvidence[]): string {
  const eligible = evidence
    .filter((entry) => entry.executionMode === "foreground" && entry.exitCode !== undefined)
    .map((entry) => `${entry.toolUseId} (${entry.command ?? "unknown command"})`)
    .join(", ");
  return eligible === ""
    ? "Run the command with the shell tool, then copy the id from the [toolUseId: ...] line that ends its result."
    : `Eligible shell command calls: ${eligible}`;
}

/** Hold the resolved citations to the contract's `commands.min` (0 when the
 *  contract declares none). Resolution already left out every citation that
 *  names no completed foreground shell call, so an attempt that cited too few
 *  real calls is refused here, and the report names the calls it can cite.
 *  Without a ledger no citation can be resolved, so any citation is refused. */
export async function checkCommandCitations(
  payload: UnknownRecord,
  min: number,
  readCommandEvidence: ReadCommandEvidence | undefined,
): Promise<readonly OutputIssue[]> {
  const commands = payload.commands_run;
  if (commands !== undefined && !Array.isArray(commands)) {
    return [{ path: "commands_run", message: "expected an array of command records" }];
  }
  const count = commands?.length ?? 0;
  if (count === 0 && min === 0) return [];
  if (!readCommandEvidence) {
    return [{ path: "commands_run", message: "command evidence is unavailable in this validation context" }];
  }
  if (count >= min) return [];
  return [{ path: "commands_run", message: `expected at least ${min} cited command run${min === 1 ? "" : "s"}`, hint: eligibleCallsHint(await readCommandEvidence()) }];
}

/** The text of one completed tool result of the submitting agent's own
 *  conversation: its text parts joined, as the model read them. */
export interface ToolResultText {
  readonly toolUseId: string;
  readonly toolName: string;
  readonly text: string;
}

export type ReadToolResults = () => Promise<readonly ToolResultText[]>;

/** A quote that occurred, after normalization, in the text of one completed
 *  tool result of the agent's own conversation. It proves only that: not
 *  where the text sits in a file, and not that the file still holds it. */
const VerifiedQuoteSchema = Schema.Struct({
  quote: Schema.String,
  verified: Schema.Literal(true),
  toolUseId: Schema.String,
  toolName: Schema.String,
});

/** A quote that no completed tool result of the agent's conversation holds.
 *  Only a handoff delivered after its correction ran out stores one. */
const UnverifiedQuoteSchema = Schema.Struct({
  quote: Schema.String,
  verified: Schema.Literal(false),
  reason: Schema.String,
});

export const QuoteValueSchema = Schema.Union([VerifiedQuoteSchema, UnverifiedQuoteSchema]);
export type QuoteValue = typeof QuoteValueSchema.Type;

const MIN_QUOTE_CHARS = 8;

/** The line gutters that the read and search tools print before each line:
 *  `12|`, a structural summary's `5-16|`, and search's `*12|` or ` 12|`.
 *  Only these tools print them, so text of any other tool keeps them. */
const GUTTERS = new Map([
  ["read", /^\d+(?:-\d+)?\|/u],
  ["search", /^[* ]\d+\|/u],
]);

function normalize(text: string, gutter?: RegExp): string {
  const lines = text.normalize("NFC").split(/\r?\n/u);
  return (gutter ? lines.map((line) => line.replace(gutter, "")) : lines).join("\n").replace(/\s+/gu, " ").trim();
}

/** Either tool's gutter, which the length check of a quote drops. */
const ANY_GUTTER = /^(?:\d+(?:-\d+)?|[* ]\d+)\|/u;

/** One tool result normalized once, with the gutter rule of its tool. */
interface NormalizedResult {
  readonly result: ToolResultText;
  readonly gutter: RegExp | undefined;
  readonly text: string;
}

function normalizeResults(results: readonly ToolResultText[]): readonly NormalizedResult[] {
  return results.map((result) => {
    const gutter = GUTTERS.get(result.toolName);
    return { result, gutter, text: normalize(result.text, gutter) };
  });
}

/** A quote matches a result when the quote, normalized with the gutter rule
 *  of that result's tool, occurs in it: a quote copied from a read or search
 *  result can carry that tool's gutter, and a quote of any other tool
 *  matches its text as printed. */
function matchQuote(results: readonly NormalizedResult[], quote: string): QuoteValue {
  const length = normalize(quote, ANY_GUTTER).length;
  if (length < MIN_QUOTE_CHARS) return { quote, verified: false, reason: `holds ${length} characters after whitespace is collapsed; quote at least ${MIN_QUOTE_CHARS}` };
  const needles = new Map<RegExp | undefined, string>();
  const needle = (gutter: RegExp | undefined): string => {
    const known = needles.get(gutter);
    if (known !== undefined) return known;
    const text = normalize(quote, gutter);
    needles.set(gutter, text);
    return text;
  };
  const hit = results.find(({ gutter, text }) => text.includes(needle(gutter)))?.result;
  return hit
    ? { quote, verified: true, toolUseId: hit.toolUseId, toolName: hit.toolName }
    : { quote, verified: false, reason: "occurs in no completed tool result of the submitting agent's own conversation" };
}

/** The quote text that a submitted value carries: the string the model sent,
 *  or the `quote` of an object that a delivered payload already resolved.
 *  A `verified` or `toolUseId` the model sent is never trusted. */
function submittedQuote(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return isRecord(value) && typeof value.quote === "string" ? value.quote : undefined;
}

/** What replaces one value of a `quote` field at its dotted path. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- boundary: a stored or submitted payload value of a quote field, which the strict decode reads after
type QuoteReplace = (value: unknown, path: string) => unknown;

/** `record` with `replace` applied to each value of a `quote` field that
 *  `fields` declares, at any depth, with its dotted path. A value of another
 *  shape stays as it is, for the strict decode to report. */
function mapQuoteValues(fields: FieldMap, record: UnknownRecord, replace: QuoteReplace, at = ""): UnknownRecord {
  const mapped = { ...record };
  for (const [key, field] of Object.entries(fields)) {
    if (Object.hasOwn(record, key)) mapped[key] = mapQuoteValue(field, record[key], at === "" ? key : `${at}.${key}`, replace);
  }
  return mapped;
}

/** One value of `field` with `replace` applied to each quote in it (refer to
 *  {@link mapQuoteValues}). */
// oxlint-disable-next-line anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters -- boundary: a stored or submitted payload value of the declared field
export function mapQuoteValue(field: Field, value: unknown, at: string, replace: QuoteReplace): unknown {
  if (value === null || value === undefined) return value;
  if (field.type === "quote") return replace(value, at);
  const item = field.of;
  if (field.type === "list" && item && Array.isArray(value)) return value.map((entry, index) => mapQuoteValue(item, entry, `${at}.${index}`, replace));
  if (!isRecord(value)) return value;
  const tag = field.type === "variant" && field.tag ? value[field.tag] : undefined;
  const nested = field.type === "object" ? field.fields : typeof tag === "string" ? field.cases?.[tag] : undefined;
  return nested === undefined ? value : mapQuoteValues(nested, value, replace, at);
}

/** Resolve every value of a `quote` field against the agent's own completed
 *  tool results. Each value becomes a {@link QuoteValue}; a value of the
 *  wrong shape stays for the strict decode to reject. The results are read
 *  once, and only when the contract declares a quote field. */
export async function resolveQuotes(fields: FieldMap, payload: UnknownRecord, readToolResults: ReadToolResults | undefined): Promise<UnknownRecord> {
  if (quotePaths(fields, "fields").length === 0) return payload;
  const results = normalizeResults(readToolResults ? await readToolResults() : []);
  return mapQuoteValues(fields, payload, (value) => {
    const quote = submittedQuote(value);
    if (quote === undefined) return value;
    return readToolResults ? matchQuote(results, quote) : { quote, verified: false, reason: "tool results are unavailable in this validation context" };
  });
}

/** One issue for each quote value that resolution could not verify. */
export function unverifiedQuoteIssues(fields: FieldMap, payload: UnknownRecord): OutputIssue[] {
  const issues: OutputIssue[] = [];
  mapQuoteValues(fields, payload, (value, path) => {
    if (isRecord(value) && value.verified === false) {
      issues.push({ path, message: `quote ${String(value.reason)}`, hint: "Copy the text exactly from a tool result of this conversation, or run the tool that shows it." });
    }
    return value;
  });
  return issues;
}
