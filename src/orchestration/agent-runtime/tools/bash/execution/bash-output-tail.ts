/**
 * Output kernel of the bash tool's managed commands: display-tail slicing,
 * byte/line bounding for the durable execution-output tail, background log
 * reading, and the result of a command that settled in its tool call.
 */

import { stat } from "node:fs/promises";

import type { TerminatedProcess } from "../../../../../infra/process/container/process-container.js";
import { redactSecrets } from "../../../../../infra/redact-secrets.js";
import { createTerminalOutputSanitizer } from "../../../../../infra/substrate/output/control-characters.js";
import type { MemoryStop } from "../../../../../infra/supervision/launch/owned-subprocess.js";
import { formatBytes } from "../../../../../protocol/client/chat/attachments.js";
import { formatDuration } from "../../../../../protocol/client/format.js";
import type { BackgroundOutputRequest } from "../../../../session/control/background-work/background-work-processes.js";
import { omissionMarker, rankableLines, renderShellLines, type ShellGap, type ShellLines } from "./bash-compressor.js";
import type { ExitEvidence } from "./exit-evidence.js";
import type { LineRanker } from "./shell-runtime-types.js";
import { silentFailureStderr } from "./shell-stderr.js";
import type { RetainedFullContent, ToolResult } from "../../types.js";

const EXECUTION_OUTPUT_TAIL_CHARS = 50 * 1024;
const EXECUTION_OUTPUT_TAIL_LINES = 1000;
const EXECUTION_OUTPUT_TAIL_MAX_BYTES = 256 * 1024;
const BG_LOG_TAIL_CHARS = 4 * 1024;
const SPOOL_READ_CHUNK_BYTES = 64 * 1024;
const SPOOL_SCAN_LINE_CHARS = 64 * 1024;
const SPOOL_QUERY_MATCH_CAP = 200;
const FOREGROUND_FULL_TEXT_MAX_CHARS = 1024 * 1024;
const LINE_TRUNCATION_MARKER = "...[line truncated]";
const FOREGROUND_HEAD_CHARS = 128 * 1024;
const FOREGROUND_TAIL_CHARS = 128 * 1024;
const DURATION_SUFFIX_THRESHOLD_MS = 2_000;
/** How many stopped processes a report names before it counts the rest. */
const STOPPED_PROCESSES_NAMED = 10;

interface SpoolSlice {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface RandomAccessSpool {
  readonly size: number;
  slice(start: number, end: number): SpoolSlice | Uint8Array | Promise<SpoolSlice | Uint8Array>;
}

type OpenSpool = (path: string) => RandomAccessSpool | Promise<RandomAccessSpool>;

/** The log of a command at its present size, which is 0 before the shell
 *  creates it. `Bun.file(path).size` calls `stat` on the calling thread, so a
 *  file system that stands still would hold the executor's event loop; this
 *  `stat` and the reads of the slices run on Bun's thread pool. */
export async function openSpoolFile(path: string): Promise<RandomAccessSpool> {
  const size = await stat(path).then((stats) => stats.size, (error: unknown) => {
    if (isMissingSpool(error)) return 0;
    throw error;
  });
  const file = Bun.file(path);
  return { size, slice: (start, end) => file.slice(start, end) };
}

async function sliceBytes(file: RandomAccessSpool, start: number, end: number): Promise<Uint8Array> {
  const slice = await file.slice(start, end);
  return slice instanceof Uint8Array ? slice : new Uint8Array(await slice.arrayBuffer());
}

function queryPrefixTable(query: string): number[] {
  const prefix = Array.from({ length: query.length }, () => 0);
  for (let index = 1, matched = 0; index < query.length;) {
    if (query[index] === query[matched]) prefix[index++] = ++matched;
    else if (matched > 0) matched = prefix[matched - 1] ?? 0;
    else index++;
  }
  return prefix;
}

function isMissingSpool(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function formatScannedOutput(retained: readonly string[], totalLines: number, offset: number | undefined, limit: number, query: string | undefined, truncatedLines: number): string {
  const truncation = truncatedLines > 0 ? `\n(${truncatedLines} oversized line(s) truncated)` : "";
  if (query) {
    if (retained.length === 0) return `No lines contain '${query}' (searched ${totalLines} lines).${truncation}`;
    const cap = Math.min(limit, SPOOL_QUERY_MATCH_CAP);
    const capped = retained.length === cap ? `\n(first ${retained.length} matches shown)` : "";
    return `${retained.length} matching line(s):\n${retained.join("\n")}${capped}${truncation}`;
  }
  const start = offset ?? Math.max(0, totalLines - retained.length);
  if (retained.length === 0) return `Output has ${totalLines} lines; offset ${start} is past the end.${truncation}`;
  const more = start + retained.length < totalLines ? `\n(${totalLines - start - retained.length} more lines; continue with offset ${start + retained.length})` : "";
  return `Lines ${start + 1}-${start + retained.length} of ${totalLines}:\n${retained.join("\n")}${more}${truncation}`;
}

async function scanSpoolForward(file: RandomAccessSpool, request: BackgroundOutputRequest): Promise<string> {
  const size = file.size;
  const retained: string[] = [];
  const query = request.query;
  const prefix = query ? queryPrefixTable(query) : [];
  const matchCap = Math.min(request.limit, SPOOL_QUERY_MATCH_CAP);
  let queryMatched = 0;
  let lineMatches = false;
  let linePreview = "";
  let lineTruncated = false;
  let truncatedLines = 0;
  let totalLines = 0;
  let endedWithNewline = false;

  const keepLine = (): void => {
    const bounded = lineTruncated ? `${linePreview}${LINE_TRUNCATION_MARKER}` : linePreview;
    if (lineTruncated) truncatedLines++;
    if (query) {
      if (lineMatches && retained.length < matchCap) retained.push(`${totalLines + 1}: ${bounded}`);
    } else if (request.offset !== undefined && totalLines >= request.offset && retained.length < request.limit) {
      retained.push(bounded);
    }
    totalLines++;
    linePreview = "";
    lineTruncated = false;
    queryMatched = 0;
    lineMatches = false;
  };

  const accept = (text: string): void => {
    for (const char of text) {
      if (char === "\n") {
        keepLine();
        endedWithNewline = true;
        continue;
      }
      endedWithNewline = false;
      if (linePreview.length < SPOOL_SCAN_LINE_CHARS) linePreview += char;
      else lineTruncated = true;
      if (!query || lineMatches) continue;
      for (let index = 0; index < char.length; index++) {
        const unit = char[index];
        while (queryMatched > 0 && unit !== query[queryMatched]) queryMatched = prefix[queryMatched - 1] ?? 0;
        if (unit === query[queryMatched]) queryMatched++;
        if (queryMatched === query.length) {
          lineMatches = true;
          break;
        }
      }
    }
  };

  const sanitizer = createTerminalOutputSanitizer(accept);
  const decoder = new TextDecoder();
  let readOffset = 0;
  while (readOffset < size) {
    const end = Math.min(size, readOffset + SPOOL_READ_CHUNK_BYTES);
    const bytes = await sliceBytes(file, readOffset, end);
    if (bytes.byteLength === 0) break;
    readOffset += bytes.byteLength;
    sanitizer.push(decoder.decode(bytes, { stream: true }));
  }
  sanitizer.push(decoder.decode());
  sanitizer.finish();
  if (!endedWithNewline || totalLines === 0) keepLine();
  return formatScannedOutput(retained, totalLines, request.offset, request.limit, query, truncatedLines);
}

export interface BoundedSpoolTail {
  lines: string[];
  reachedStart: boolean;
  totalLines?: number;
  truncatedLines: number;
}

async function scanSanitizedSpool(file: RandomAccessSpool, accept: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  const sanitizer = createTerminalOutputSanitizer(accept);
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + SPOOL_READ_CHUNK_BYTES);
    const bytes = await sliceBytes(file, offset, end);
    if (bytes.byteLength === 0) break;
    offset += bytes.byteLength;
    sanitizer.push(decoder.decode(bytes, { stream: true }));
  }
  sanitizer.push(decoder.decode());
  sanitizer.finish();
}

/** Scans normalized sanitized output forward and retains only the requested line ring and bounded current-line preview. */
export async function readBoundedSpoolTail(file: RandomAccessSpool, limit: number): Promise<BoundedSpoolTail> {
  const lines: string[] = [];
  let current = "";
  let currentTruncated = false;
  let truncatedLines = 0;
  let totalLines = 0;
  let endedWithNewline = false;

  const keepLine = (): void => {
    const line = currentTruncated ? `${current}${LINE_TRUNCATION_MARKER}` : current;
    if (currentTruncated) truncatedLines++;
    totalLines++;
    if (limit > 0) {
      lines.push(line);
      if (lines.length > limit) lines.shift();
    }
    current = "";
    currentTruncated = false;
  };

  await scanSanitizedSpool(file, (text) => {
    for (const char of text) {
      if (char === "\n") {
        keepLine();
        endedWithNewline = true;
      } else {
        endedWithNewline = false;
        if (current.length < SPOOL_SCAN_LINE_CHARS) current += char;
        else currentTruncated = true;
      }
    }
  });
  if (!endedWithNewline && (current.length > 0 || currentTruncated)) keepLine();

  return { lines, reachedStart: true, totalLines, truncatedLines };
}

function formatSpoolTail(tail: BoundedSpoolTail, limit: number): string {
  if (tail.lines.length === 0) return "Lines 1-1 of 1:\n";
  const truncation = tail.truncatedLines > 0 ? `\n(${tail.truncatedLines} oversized line(s) truncated)` : "";
  if (!tail.reachedStart) return `Last ${tail.lines.length} lines:\n${tail.lines.join("\n")}${truncation}`;
  return formatScannedOutput(tail.lines, tail.totalLines ?? tail.lines.length, undefined, limit, undefined, tail.truncatedLines);
}

async function scanSpoolTail(file: RandomAccessSpool, limit: number): Promise<string> {
  return formatSpoolTail(await readBoundedSpoolTail(file, limit), limit);
}

/** Reads and formats one bounded process-output request without materializing the Bash spool. */
export async function readBackgroundProcessOutput(logPath: string, request: BackgroundOutputRequest, openSpool: OpenSpool = openSpoolFile): Promise<string> {
  try {
    const file = await openSpool(logPath);
    return request.offset === undefined && request.query === undefined
      ? await scanSpoolTail(file, request.limit)
      : await scanSpoolForward(file, request);
  } catch (error) {
    if (isMissingSpool(error)) return "Lines 1-1 of 1:\n";
    throw error;
  }
}


/** The end of a command's sanitized output, and what came before it. */
export interface OutputTail {
  readonly text: string;
  /** How many newlines came before `text`. It is 0 when `text` starts inside the first line. */
  readonly omittedLines: number;
  readonly omittedCharacters: number;
}

/** Bounds sanitized settled display text by the existing line and UTF-8 byte
 *  limits. A first line states how many lines are not shown, or how many
 *  characters when the cut is inside the first line. */
export function boundedExecutionOutputTail(sanitized: string): string {
  return withOmissionMarker(boundOutputTail({ text: sanitized, omittedLines: 0, omittedCharacters: 0 }));
}

/** The tail under the line that counts what is not shown, if anything is not. */
export function withOmissionMarker({ text, omittedLines, omittedCharacters }: OutputTail): string {
  if (omittedLines > 0) return `${omissionMarker(omittedLines, "lines")}\n${text}`;
  return omittedCharacters > 0 ? `${omissionMarker(omittedCharacters, "characters")}\n${text}` : text;
}

/** Cuts a tail to the line and byte limits of display text, and counts what the cut takes. */
export function boundOutputTail({ text, omittedLines, omittedCharacters }: OutputTail): OutputTail {
  const bounded = lastLinesAndBytes(text);
  const cut = text.slice(0, text.length - bounded.length);
  return { text: bounded, omittedLines: omittedLines + countNewlines(cut), omittedCharacters: omittedCharacters + cut.length };
}

function lastLinesAndBytes(sanitized: string): string {
  const lines = sanitized.split("\n");
  const lineBounded = lines.length > EXECUTION_OUTPUT_TAIL_LINES
    ? lines.slice(sanitized.endsWith("\n") ? -(EXECUTION_OUTPUT_TAIL_LINES + 1) : -EXECUTION_OUTPUT_TAIL_LINES).join("\n")
    : sanitized;
  const encoder = new TextEncoder();
  if (encoder.encode(lineBounded).byteLength <= EXECUTION_OUTPUT_TAIL_MAX_BYTES) return lineBounded;
  let low = 0;
  let high = lineBounded.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (encoder.encode(lineBounded.slice(middle)).byteLength <= EXECUTION_OUTPUT_TAIL_MAX_BYTES) high = middle;
    else low = middle + 1;
  }
  let start = low;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(lineBounded[start] ?? "")) start++;
  return lineBounded.slice(start);
}

/** A command's settled foreground output. A `complete` view holds all of
 *  its sanitized text. A `bounded` view keeps a head and a tail around an
 *  exactly counted gap, and names the retained file that holds every byte. */
export type ForegroundView =
  | { readonly kind: "complete"; readonly text: string }
  | { readonly kind: "bounded"; readonly head: string; readonly tail: string; readonly gap: ShellGap; readonly file: RetainedFullContent };

export interface SettledShellOutput {
  readonly foreground: ForegroundView;
  readonly notificationTail: string;
  /** What a transcript row can show of the output. */
  readonly displayTail: OutputTail;
}
interface ShellOutputAccumulator {
  push(text: string): void;
  /** Counts and hashes raw output bytes as they reach the retained file. */
  addBytes(bytes: Uint8Array): void;
  reset(): void;
  /** The live tail: the ended lines, then `openLine`, the open line as the
   *  terminal sanitizer shows it now. */
  displayTail(openLine: string): string;
  finalize(logPath: string): SettledShellOutput;
}

interface BoundedTextChunks {
  append(text: string): void;
  clear(): void;
  text(): string;
}

function boundedTextChunks(limit: number): BoundedTextChunks {
  let chunks: string[] = [];
  let first = 0;
  let length = 0;
  return {
    append(text) {
      if (!text) return;
      chunks.push(text);
      length += text.length;
      let excess = length - limit;
      while (excess > 0 && first < chunks.length) {
        const chunk = chunks[first] ?? "";
        if (chunk.length <= excess) {
          excess -= chunk.length;
          length -= chunk.length;
          first++;
        } else {
          chunks[first] = chunk.slice(excess);
          length -= excess;
          excess = 0;
        }
      }
      if (first > 1024 && first * 2 > chunks.length) {
        chunks = chunks.slice(first);
        first = 0;
      }
    },
    clear() {
      chunks = [];
      first = 0;
      length = 0;
    },
    text: () => chunks.slice(first).join(""),
  };
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

/** Cuts the head after its last newline and the tail after its first, so
 *  the gap holds whole lines and its count is exact from the running
 *  newline total. A window without a newline stays a fragment of one long
 *  line, and the gap then counts characters. */
function boundedView(headWindow: string, tailWindow: string, totalChars: number, totalNewlines: number, file: RetainedFullContent): ForegroundView {
  const headEnd = headWindow.lastIndexOf("\n");
  const tailStart = tailWindow.indexOf("\n");
  const head = headEnd === -1 ? headWindow : headWindow.slice(0, headEnd + 1);
  const tail = tailStart === -1 ? tailWindow : tailWindow.slice(tailStart + 1);
  const gap: ShellGap = headEnd === -1 || tailStart === -1
    ? { unit: "characters", count: totalChars - head.length - tail.length }
    : { unit: "lines", count: totalNewlines - countNewlines(head) - countNewlines(tail) };
  return { kind: "bounded", head, tail, gap, file };
}

/** Accumulates one bounded, sanitized view while output is consumed and settles it once. */
export function createShellOutputAccumulator(): ShellOutputAccumulator {
  let head = "";
  const tail = boundedTextChunks(FOREGROUND_FULL_TEXT_MAX_CHARS);
  let totalChars = 0;
  let totalNewlines = 0;
  let retainedBytes = 0;
  let hasher = new Bun.CryptoHasher("sha256");
  let settled: SettledShellOutput | undefined;

  return {
    push(text) {
      if (settled) throw new Error("Shell output arrived after settlement");
      if (head.length < FOREGROUND_HEAD_CHARS) head += text.slice(0, FOREGROUND_HEAD_CHARS - head.length);
      tail.append(text);
      totalChars += text.length;
      totalNewlines += countNewlines(text);
    },
    addBytes(bytes) {
      if (settled) throw new Error("Shell output arrived after settlement");
      retainedBytes += bytes.byteLength;
      hasher.update(bytes);
    },
    reset() {
      if (settled) throw new Error("Shell output reset after settlement");
      head = "";
      tail.clear();
      totalChars = 0;
      totalNewlines = 0;
      retainedBytes = 0;
      hasher = new Bun.CryptoHasher("sha256");
    },
    displayTail: (openLine) => `${tail.text()}${openLine}`.slice(-EXECUTION_OUTPUT_TAIL_CHARS),
    finalize(logPath) {
      if (settled) return settled;
      const retainedTail = tail.text();
      // Bounded once the retained text lost characters; sanitized text can be
      // far shorter than its bytes, and then every character is still here.
      const foreground: ForegroundView = totalChars > FOREGROUND_FULL_TEXT_MAX_CHARS
        ? boundedView(head, retainedTail.slice(-FOREGROUND_TAIL_CHARS), totalChars, totalNewlines, { path: logPath, bytes: retainedBytes, sha256: hasher.digest("hex") })
        : { kind: "complete", text: retainedTail };
      settled = {
        foreground,
        notificationTail: retainedTail.slice(-BG_LOG_TAIL_CHARS).trim(),
        displayTail: boundOutputTail({ text: retainedTail, omittedLines: totalNewlines - countNewlines(retainedTail), omittedCharacters: totalChars - retainedTail.length }),
      };
      return settled;
    },
  };
}

/** The real lines of one captured segment. A terminating newline ends the
 *  last line and does not start another, so blank lines are kept and none
 *  is added. */
function segmentLines(segment: string): string[] {
  if (segment === "") return [];
  return (segment.endsWith("\n") ? segment.slice(0, -1) : segment).split("\n");
}

function foregroundLines(foreground: ForegroundView): ShellLines {
  if (foreground.kind === "complete") return { head: segmentLines(foreground.text), tail: [] };
  return { head: segmentLines(foreground.head), gap: foreground.gap, tail: segmentLines(foreground.tail) };
}

/** The model-facing text of one settled foreground command, with the
 *  recovery source the tool-output boundary needs when lines were dropped:
 *  the complete text when a rule dropped lines, or the retained file of a
 *  bounded capture. */
interface ShellObservation extends Pick<ToolResult, "fullContent" | "retainedFullContent"> {
  readonly text: string;
}

export const isNoOutput = (foreground: ForegroundView): boolean => foreground.kind === "complete" && foreground.text.trim() === "";

/** Shapes one settled foreground command for the model. `raw` keeps every
 *  captured line. Whitespace-only output is no output; other output keeps
 *  its blank lines. `scores` come from `rankForegroundLines` for the same
 *  command and output. */
export function shellObservation(command: string, foreground: ForegroundView, raw: boolean, scores?: readonly number[]): ShellObservation {
  if (isNoOutput(foreground)) return { text: "" };
  const rendered = renderShellLines(command, foregroundLines(foreground), raw, scores);
  if (foreground.kind === "bounded") return { text: rendered.output, retainedFullContent: foreground.file };
  return rendered.compressed ? { text: rendered.output, fullContent: foreground.text } : { text: rendered.output };
}

/** The scores that choose the kept lines of one command's output, and what
 *  they were scored against. */
interface LineRanking {
  readonly scores: readonly number[];
  readonly against: "summary" | "command";
}

/** Asks `rankLines` how well each line of settled output matches what the
 *  command is for (ARCH-TOOLS-072). Undefined when no agent reads the output,
 *  when the shell would not cut it, or when it has no scores; the shell's own
 *  rule then applies. */
export async function rankForegroundLines(input: {
  /** Absent for output that no agent reads. */
  readonly rankLines: LineRanker | undefined;
  readonly command: string;
  /** Masked already, as `normalizeShellSummary` returns it. */
  readonly summary: string | undefined;
  readonly foreground: ForegroundView;
  readonly rawOutput: boolean;
  readonly sessionKey: string;
  readonly signal: AbortSignal | undefined;
}): Promise<LineRanking | undefined> {
  const { rankLines, command, summary, foreground, sessionKey, signal } = input;
  if (rankLines === undefined) return undefined;
  const lines = isNoOutput(foreground) ? undefined : rankableLines(command, foregroundLines(foreground), input.rawOutput);
  if (lines === undefined) return undefined;
  const masked = redactSecrets(lines.join("\n")).split("\n");
  // The mask of a private key replaces several lines, so a score would name the wrong line.
  if (masked.length !== lines.length) return undefined;
  const scores = await rankLines({ command: redactSecrets(command), ...(summary === undefined ? {} : { summary }), lines: masked, sessionKey, ...(signal ? { signal } : {}) });
  return scores && { scores, against: summary === undefined ? "command" : "summary" };
}

/** How the agent that ran a command can keep a server running, which the
 *  report of the processes the command's exit stopped names (PI-AGENT-170):
 *  a background command that may outlive the runtime, a background command,
 *  or a foreground command that moves to managed work at the runtime cap and,
 *  outside an unattended chat, on Detach. */
export type ServerLaunch = "persistent" | "background" | "foreground" | "unattended-foreground";

function serverLaunchAdvice(launch: ServerLaunch): string {
  const background = launch === "persistent" || launch === "background";
  if (background) return `Start a server as its own command with background: true${launch === "persistent" ? ", and add persist_after_exit: true if it must keep running after the runtime exits" : ""}.`;
  return `Run a server as its own command in the foreground; it moves to managed work at the runtime cap${launch === "foreground" ? " or on Detach" : ""}, and the process tool then manages it.`;
}

/** The tool result of a command that an interrupt of the turn ended while its
 *  call held it: the output until then, and that its effects can be partial. */
export function interruptedForegroundResult(command: string, foreground: ForegroundView, rawOutput: boolean): ToolResult {
  const { text, ...recovery } = shellObservation(command, foreground, rawOutput);
  const interrupted = "[The command was interrupted while it ran. It may have partly completed.]";
  return { content: text ? `${text}\n${interrupted}` : interrupted, outcome: "interrupted", ...recovery };
}

/** The line that names the processes a command left running, which the
 *  runtime stopped when the command exited, and how the agent keeps a server
 *  running instead (PI-AGENT-170). Without `launch`, it names them only. */
export function stoppedAtExitNote(stopped: readonly TerminatedProcess[], launch: ServerLaunch | undefined): string {
  const named = stopped.slice(0, STOPPED_PROCESSES_NAMED).map(({ pid, name }) => name === undefined ? `PID ${pid}` : `${name} (PID ${pid})`);
  const unnamed = stopped.length - named.length;
  const listed = new Intl.ListFormat("en", { type: "conjunction" }).format(unnamed > 0 ? [...named, `${unnamed} more`] : named);
  const one = stopped.length === 1;
  const advice = launch === undefined ? "" : ` ${serverLaunchAdvice(launch)}`;
  return `[The command left ${stopped.length} ${one ? "process" : "processes"} running: ${listed}. ${one ? "It was" : "They were"} stopped when the command exited.${advice}]`;
}

/** The same explanation goes to the agent and the command's settled transcript tail. */
export function memoryStopNote({ bytes, limitBytes, combinedBytes }: MemoryStop): string {
  const usage = combinedBytes === undefined
    ? `This command used ${formatBytes(bytes)}`
    : `Under critical memory pressure, Flywheel commands used ${formatBytes(combinedBytes)} together. This command was the largest at ${formatBytes(bytes)}`;
  return `Stopped: memory limit (${formatBytes(limitBytes)}). ${usage}. Use smaller batches or run less work in parallel before retrying.`;
}

/** The tool result of a command that settled in its tool call, whichever
 *  path ran it: its output, a note when its lines were chosen by relevance, a
 *  note when its deadline ended it, a stderr note when it failed with no
 *  output, a note naming the processes its exit stopped, a note naming the
 *  failures that its last pipeline hides, and its exit code with the duration
 *  of a slow run. A deadline reports exit code 124, as
 *  `timeout` does. The caller adds what the transcript row shows
 *  (`ManagedSettlement.displayOutput`). */
export function settledForegroundResult(input: {
  readonly command: string;
  readonly rawOutput: boolean;
  readonly ranking: LineRanking | undefined;
  readonly settled: {
    readonly exit: { readonly code: number | null; readonly memoryStop?: MemoryStop; readonly stoppedAtExit?: readonly TerminatedProcess[] };
    readonly output: SettledShellOutput;
    readonly durationMs: number;
    readonly evidence: ExitEvidence;
  };
  readonly stderrTail: string;
  /** The deadline in seconds, when it ended the command. */
  readonly expiredDeadlineSec: number | undefined;
  readonly serverLaunch: ServerLaunch | undefined;
}): ToolResult {
  const { command, rawOutput, ranking, settled: { exit, output, durationMs, evidence }, expiredDeadlineSec } = input;
  const timedOut = !exit.memoryStop && expiredDeadlineSec !== undefined;
  const { hiddenFailure, noMatch } = timedOut ? {} : evidence;
  const { text, ...recovery } = shellObservation(command, output.foreground, rawOutput, ranking?.scores);
  const exitCode = timedOut ? 124 : (exit.code ?? 1);
  const parts: string[] = [];
  if (exit.memoryStop) parts.push(memoryStopNote(exit.memoryStop));
  if (timedOut) parts.push(`[Command timed out after ${expiredDeadlineSec}s; killed] Inspect useful partial output or artifacts, and complete required work without blindly repeating the destructive deadline.`);
  if (text) parts.push(text);
  else if (!timedOut) parts.push("(no output)");
  if (ranking && recovery.fullContent !== undefined) parts.push(`[Lines chosen by relevance to the ${ranking.against} of this call, beside the start, the end, and every error or warning line.]`);
  const stderrNote = silentFailureStderr(exitCode, text, input.stderrTail);
  if (stderrNote) parts.push(stderrNote);
  if (exit.stoppedAtExit !== undefined) parts.push(stoppedAtExitNote(exit.stoppedAtExit, input.serverLaunch));
  if (hiddenFailure) parts.push(hiddenFailure);
  const commandOutput = parts.join("\n");
  const exitLine = durationMs >= DURATION_SUFFIX_THRESHOLD_MS ? `[exit code: ${exitCode} in ${formatDuration(durationMs)}]` : `[exit code: ${exitCode}]`;
  return {
    content: commandOutput === "" ? exitLine : `${commandOutput}\n${exitLine}`,
    outcome: timedOut || exit.memoryStop ? "error" : "ok",
    details: { background: false, exitCode, durationMs, ...(noMatch ? { noMatch } : {}), ...(hiddenFailure ? { hiddenFailure: true } : {}) },
    commandOutput: { output: commandOutput },
    ...recovery,
  };
}

/** Reads one bounded growth interval while preserving decoder and sanitizer state between 64 KiB reads. */
export async function readSpoolGrowth(file: RandomAccessSpool, start: number, accept: (bytes: Uint8Array) => void): Promise<number> {
  const size = file.size;
  let offset = start;
  while (offset < size) {
    const end = Math.min(size, offset + SPOOL_READ_CHUNK_BYTES);
    const bytes = await sliceBytes(file, offset, end);
    if (bytes.byteLength === 0) break;
    offset += bytes.byteLength;
    accept(bytes);
  }
  return offset;
}

/** Emits already-sanitized accumulated live output and suppresses unchanged payloads. */
export function createTailEmitter(emit: (text: string) => void): (buffer: string) => boolean {
  let last = "";
  return (buffer) => {
    if (buffer === last) return false;
    last = buffer;
    emit(buffer);
    return true;
  };
}
