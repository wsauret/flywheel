/**
 * Unified read tool for numbered text lines and base64-encoded images, with
 * text/image/multi-range/symbol implementations and the factory/wiring layer.
 * Display metadata (verbs, detail formatting) lives in
 * `infra/substrate/output/tools/displays/read.ts`.
 */

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { errnoCode } from "../../../../infra/platform/files/system-error.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js";
import type { LineRange as LedgerLineRange } from "../files/file-read-ledger.js";
import { executePathBatch, hasKind, inputPath, missingPathHint, prepareReadOnlyPathInput, toolPathOf } from "../files/tool-paths.js";
import { listDefinition } from "../search/list.js";
import { searchDefinition } from "../search/search.js";
import { prepareSearchPathInput } from "../search/search-paths.js";
import { resizeImage } from "./image-resize.js";
import { checkNumericRange } from "../input/numeric-input.js";
import { truncateUtf8Prefix } from "../../../../infra/substrate/output/text/truncate-output.js";
import { TOOL_RESULT_MAX_BYTES } from "../results/truncation.js";
import { isRawSelector, type LineRange, parseSel, splitPathAndSel } from "./read-selectors.js";
import { decodeTextSnapshot, readTextWindows } from "./read-text-windows.js";
import { formatFileMap, generateFileMap, lookupSymbol } from "./structural-map.js";
import { renderStructuralSummary, summarizeStructure } from "./structural-summary.js";
import { detectTreeSitterLanguage } from "./tree-sitter-code.js";
import type { DispatchedToolContext, RuntimeTool, RuntimeToolInput, ToolContext, ToolResult } from "../types.js";
import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";

const log = Log.create({ service: "agent-read" });

interface MimeTypesByExtension {
  [extension: string]: string;
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".ico",
  ".avif",
  ".heic",
  ".heif",
]);

const RANGE_LEADING_CONTEXT_LINES = 1;
const RANGE_TRAILING_CONTEXT_LINES = 3;

function isImageExtension(ext: string): boolean {
  return IMAGE_EXTENSIONS.has(ext.toLowerCase());
}

type ResolvedReadInput = {
  resolvedPath: string;
  ext: string;
  offset: number;
  limit: number;
  hasMap: boolean;
  symbol: string | undefined;
  raw: boolean;
  multiRanges: readonly LineRange[] | undefined;
  summarize: boolean;
  cleanPath: string;
  rawPath: string;
};

async function resolveReadInput(input: RuntimeToolInput, context: ToolContext): Promise<{ error: ToolResult } | ResolvedReadInput> {
  // Belt for direct execute() callers; dispatched calls are pre-validated in tool-dispatch.
  const rawPath = input.path;
  if (typeof rawPath !== "string") {
    return { error: { content: "read was called without a 'path' string. Provide the absolute or cwd-relative path of the file you want to read as 'path'.", outcome: "error" } };
  }

  const { path: cleanPath, sel } = splitPathAndSel(rawPath);
  const parsed = parseSel(sel);
  const raw = isRawSelector(parsed);

  const symbolInput = input.symbol;
  const symbol = typeof symbolInput === "string" && symbolInput.length > 0 ? symbolInput : undefined;
  const hasSymbol = symbol !== undefined;
  const hasMap = input.map === true;

  if (hasSymbol && hasMap) {
    return { error: { content: "Parameters 'symbol' and 'map' are mutually exclusive.", outcome: "error" } };
  }
  const resolvedPath = await toolPathOf(context, cleanPath);

  let offset: number;
  let limit: number;
  let multiRanges: readonly LineRange[] | undefined;

  if (parsed.kind === "lines") {
    if (parsed.ranges.length > 1) {
      multiRanges = parsed.ranges;
      offset = 0;
      limit = DEFAULT_LINE_LIMIT;
    } else {
      const first = parsed.ranges[0];
      // Expand single-range reads with context to reduce follow-up reads when
      // the requested boundary omits nearby context.
      const contextStart = Math.max(1, first.startLine - RANGE_LEADING_CONTEXT_LINES);
      offset = contextStart - 1; // convert 1-indexed to 0-indexed
      limit = first.endLine !== undefined
        ? first.endLine + RANGE_TRAILING_CONTEXT_LINES - contextStart + 1
        : DEFAULT_LINE_LIMIT;
    }
  } else {
    const offsetCheck = checkNumericRange(input.offset, "offset", { min: 0 });
    if ("error" in offsetCheck) return { error: { content: offsetCheck.error, outcome: "error" } };
    const limitCheck = checkNumericRange(input.limit, "limit", { min: 1 });
    if ("error" in limitCheck) return { error: { content: limitCheck.error, outcome: "error" } };
    offset = offsetCheck.value !== undefined ? Math.floor(offsetCheck.value) : 0;
    limit = limitCheck.value !== undefined ? Math.floor(limitCheck.value) : DEFAULT_LINE_LIMIT;
  }

  return {
    resolvedPath,
    ext: extname(resolvedPath).toLowerCase(),
    offset,
    limit,
    hasMap,
    symbol,
    raw,
    summarize: sel === undefined && input.offset === undefined && input.limit === undefined && !hasMap && !hasSymbol,
    multiRanges,
    cleanPath,
    rawPath,
  };
}

// Read implementations (formerly read-helpers.ts, split only to satisfy the
// old 400-line cap; single consumer, merged back).

/** Records which lines of the decoded file the model saw, so a later edit can judge its read evidence. */
type RecordCoverage = (coverage: "full" | readonly LedgerLineRange[]) => Promise<void>;

function coverageRecorder(context: ToolContext, resolvedPath: string, sha256: string): RecordCoverage {
  const ledger = context.readLedger;
  if (!ledger) return async () => {};
  return async (coverage) => ledger.recordRead(
    await resolveCanonicalMutationPath(resolvedPath),
    sha256,
    coverage,
    await context.projectionReader?.capturePosition() ?? 0,
  );
}

/** The lines a result returned: every line of the file, one range, or none. */
function shownCoverage(startLine: number, shown: number, totalLines: number): "full" | readonly LedgerLineRange[] {
  if (shown === 0) return [];
  return startLine === 1 && shown >= totalLines ? "full" : [{ start: startLine, end: startLine + shown - 1 }];
}

const byteLength = (text: string) => Buffer.byteLength(text, "utf-8");

/** Whole lines of one window that fit a byte budget. */
interface FittedLines {
  /** The shown lines, numbered unless raw, or the marked prefix of a first line longer than the budget. */
  readonly text: string;
  /** Whole lines shown, from the window's first line. A marked prefix is not a shown line. */
  readonly shown: number;
}

/** Fit whole lines of `lines`, the first of which is line `startLine`, into `budget` bytes. With `longLine`, a first
 *  line that alone exceeds the budget shows its valid UTF-8 prefix and a marker, so every read makes progress; a
 *  budget too small for any prefix and its marker shows nothing. */
function fitLines(lines: readonly string[], startLine: number, raw: boolean, budget: number, longLine?: { has: CapabilityCheck | undefined }): FittedLines {
  const shown: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    const formatted = raw ? line : `${startLine + index}|${line}`;
    used += byteLength(formatted) + (index > 0 ? 1 : 0);
    if (used > budget) {
      if (index === 0 && longLine) return { text: longLinePrefix(line, startLine, raw, budget, longLine.has), shown: 0 };
      break;
    }
    shown.push(formatted);
  }
  return { text: shown.join("\n"), shown: shown.length };
}

function longLinePrefix(line: string, lineNumber: number, raw: boolean, budget: number, has: CapabilityCheck | undefined): string {
  const lead = raw ? "" : `${lineNumber}|`;
  const total = byteLength(line);
  const marker = (shown: number) => `\n[Line ${lineNumber} is longer than the output limit: showed ${shown} of its ${total} bytes.${has?.("bash") === false ? "" : " Use the bash tool to see the rest of the line."}]`;
  const prefix = truncateUtf8Prefix(line, Math.max(0, budget - byteLength(lead) - byteLength(marker(total))));
  return prefix.length === 0 ? "" : `${lead}${prefix}${marker(byteLength(prefix))}`;
}

/** The notice of a window that the byte budget ended before its requested last line. */
function outputLimitNotice(lastShown: number, first: number, last: number): string {
  return `(Output limit reached at line ${lastShown} of the requested ${first}-${last}. Use offset=${lastShown} to continue reading.)`;
}

function moreLinesNotice(endLine: number, totalLines: number): string {
  const remaining = totalLines - endLine;
  return `(${remaining} more line${remaining !== 1 ? "s" : ""} not shown. Use offset=${endLine} to continue reading.)`;
}

/** The map of a read: `requested` by `map: true`, or appended to a truncated read. */
interface MapRule {
  readonly requested: boolean;
  readonly text: () => Promise<string | undefined>;
}

/** A map that the read did not request rides along only within one fifth of the budget. */
async function autoMapPart(map: MapRule, budget: number): Promise<string> {
  const text = await map.text();
  if (text === undefined) return "";
  const part = `\n${text}`;
  return byteLength(part) <= budget / 5 ? part : "\n(Structural map omitted: it is larger than one fifth of the output limit. Read with map: true to get it.)";
}

/** A requested map that leaves no room for a file line, cut at a whole row when it alone exceeds the budget. */
function mapOnly(map: string, budget: number): string {
  const rows = map.split("\n");
  const count = (shown: number) => `\n(${shown} of ${rows.length} map rows shown; no file lines fit the output limit.)`;
  const fitted = fitLines(rows, 1, true, budget - byteLength(count(rows.length)));
  return `${fitted.text}${count(fitted.shown)}`;
}

/** One requested window of file lines. */
interface TextWindow {
  readonly lines: readonly string[];
  readonly startLine: number;
  readonly totalLines: number;
  /** Text before the lines, such as the start-line header or a fallback warning. */
  readonly lead: string;
  readonly raw: boolean;
  /** Whether a window that every line fits says how many lines of the file follow it. */
  readonly countsRest: boolean;
}

/** Page one window into `budget` bytes, whole lines only (ARCH-TOOLS-057). Framing is sized first: the lead, the
 *  notice, and the map. The lines fill the rest. Returns the result text and the whole lines it holds. */
async function pageWindow(window: TextWindow, budget: number, has: CapabilityCheck | undefined, map?: MapRule): Promise<FittedLines> {
  const { lines, startLine, totalLines, lead, raw } = window;
  const lastRequested = startLine + lines.length - 1;
  const fileContinues = lines.length > 0 && lastRequested < totalLines;
  const requestedText = map?.requested ? await map.text() : undefined;
  const requestedMap = requestedText === undefined ? "" : `\n${requestedText}`;
  const autoMap = async () => map && !map.requested ? autoMapPart(map, budget) : "";

  const restNotice = window.countsRest && fileContinues ? `\n${moreLinesNotice(lastRequested, totalLines)}` : "";
  const trailer = requestedMap + (fileContinues ? await autoMap() : "");
  const whole = fitLines(lines, startLine, raw, budget - byteLength(lead + restNotice + trailer));
  const wholeText = `${lead}${whole.text}${restNotice}${trailer}`;
  if (whole.shown === lines.length && byteLength(wholeText) <= budget) return { text: wholeText, shown: whole.shown };

  const cutTrailer = requestedMap + await autoMap();
  const reserved = byteLength(`${lead}\n${outputLimitNotice(lastRequested, startLine, lastRequested)}${cutTrailer}`);
  const page = fitLines(lines, startLine, raw, budget - reserved, requestedText === undefined ? { has } : undefined);
  // A requested map is kept whole only beside at least one whole file line; otherwise the map fills the result.
  if (requestedText !== undefined && page.shown === 0) return { text: lead + mapOnly(requestedText, budget - byteLength(lead)), shown: 0 };
  const notice = page.text.length === 0
    ? `(No lines shown: the output limit was reached before line ${startLine}.)`
    : outputLimitNotice(startLine + Math.max(page.shown, 1) - 1, startLine, lastRequested);
  return { text: `${lead}${page.text}${page.text.length === 0 ? "" : "\n"}${notice}${cutTrailer}`, shown: page.shown };
}

interface ReadableFile {
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  stream(): ReadableStream<Uint8Array>;
}

const DEFAULT_LINE_LIMIT = 2000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const MIME_MAP: MimeTypesByExtension = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function fileByteStream(path: string): ReadableStream<Uint8Array> {
  const source = createReadStream(path);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      source.on("data", (chunk) => controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      source.once("end", () => controller.close());
      source.once("error", (error) => controller.error(error));
    },
    cancel() {
      source.destroy();
    },
  });
}

/** Stats the file, so a missing file fails before any content is read. Text
 *  reads stream unless a structural parse needs the whole snapshot. */
async function openFile(path: string): Promise<ReadableFile> {
  const { size } = await stat(path);
  return {
    size,
    arrayBuffer: async () => Uint8Array.from(await readFile(path)).buffer,
    stream: () => fileByteStream(path),
  };
}

/** Reads the image file at the absolute `filePath` as the read tool returns it: one image part, downscaled to the
 *  read limits, whose source is the path relative to `cwd`, and a size note, or an error result for an unsupported
 *  type, a file over 20 MB, or bytes that do not decode. Throws when the file cannot be opened. `open` gives the bytes of
 *  a file that is not on this computer's disk. */
export async function readImage(filePath: string, cwd: string, open: (path: string) => Promise<Pick<ReadableFile, "size" | "arrayBuffer">> = openFile): Promise<ToolResult> {
  const ext = extname(filePath).toLowerCase();
  const mediaType = MIME_MAP[ext];
  if (!mediaType) {
    return {
      content: `Unsupported image format '${ext}'. Supported: ${Object.keys(MIME_MAP).join(", ")}`,
      outcome: "error",
    };
  }

  const file = await open(filePath);

  if (file.size > MAX_IMAGE_BYTES) {
    return {
      content: `Image too large (${file.size} bytes). Maximum is ${MAX_IMAGE_BYTES} bytes (20MB).`,
      outcome: "error",
    };
  }

  const buffer = await file.arrayBuffer();
  const base64 = Buffer.from(buffer).toString("base64");

  const resized = await resizeImage(base64);
  const source = inputPath(cwd, filePath);

  if (resized.kind === "decoded") {
    log.debug("image read", { path: filePath, size: file.size, mediaType: resized.mimeType, resized: resized.wasResized });
    const size = resized.wasResized
      ? `Image resized from ${resized.originalWidth}x${resized.originalHeight} to ${resized.width}x${resized.height}`
      : `${resized.width}x${resized.height}`;
    const encoding = resized.data === base64 ? "" : `, re-encoded as ${resized.mimeType}${resized.firstFrameOnly ? ", first frame only" : ""}`;
    const note = `(${size}${encoding})`;
    return {
      content: [
        { type: "image", mediaType: resized.mimeType, data: resized.data, source },
        { type: "text", text: note },
      ],
      outcome: "ok",
    };
  }
  if (resized.kind === "unreadable") {
    return {
      content: `Cannot read ${filePath} as an image: ${resized.reason}.`,
      outcome: "error",
    };
  }

  // Without the decoder nothing is known about the bytes, so they go as the extension names them.
  log.debug("image read (no decoder)", { path: filePath, size: file.size, mediaType });
  return {
    content: [{ type: "image", mediaType, data: base64, source }],
    outcome: "ok",
  };
}

/** How a read pages its text: the byte budget of its result, the reader's tools, and raw output. */
interface PageOptions {
  readonly budget: number;
  readonly raw: boolean;
  readonly has: CapabilityCheck | undefined;
}

/** Page one window, record the whole lines the result returned, and return them. */
async function readWindow(window: Omit<TextWindow, "raw">, page: PageOptions, seen: RecordCoverage, map?: MapRule): Promise<ToolResult> {
  const { text, shown } = await pageWindow({ ...window, raw: page.raw }, page.budget, page.has, map);
  await seen(shownCoverage(window.startLine, shown, window.totalLines));
  const result: ToolResult = { content: text, outcome: "ok" };
  if (!page.raw) result.details = { displayContent: { text: window.lines.slice(0, shown).join("\n"), startLine: window.startLine } };
  return result;
}

/** A read from the first line after a warning, for a symbol read that cannot find its symbol. */
function fallbackRead(lines: readonly string[], totalLines: number, warning: string, page: PageOptions, seen: RecordCoverage): Promise<ToolResult> {
  return readWindow({ lines: lines.slice(0, DEFAULT_LINE_LIMIT), startLine: 1, totalLines, lead: warning, countsRest: true }, page, seen);
}

const NO_MAP_WARNING = "[Warning: structural map not available for this file type. Falling back to normal read.]\n";

async function readSymbol(
  filePath: string,
  allLines: string[],
  totalLines: number,
  symbolQuery: string,
  seen: RecordCoverage,
  page: PageOptions,
): Promise<ToolResult> {
  const fileMap = await generateFileMap({ path: filePath, text: allLines.join("\n") });
  if (!fileMap) return fallbackRead(allLines, totalLines, NO_MAP_WARNING, page, seen);

  const result = lookupSymbol(fileMap, symbolQuery);

  switch (result.type) {
    case "found": {
      const sym = result.symbol;
      return readWindow({
        lines: allLines.slice(sym.startLine - 1, sym.endLine),
        startLine: sym.startLine,
        totalLines,
        lead: `[Symbol: ${sym.name} (${sym.kind}), lines ${sym.startLine}-${sym.endLine} of ${totalLines} total]\n`,
        countsRest: false,
      }, page, seen);
    }
    case "ambiguous": {
      const listing = result.candidates
        .map((c) => `  ${c.name} (${c.kind}): lines ${c.startLine}-${c.endLine}`)
        .join("\n");
      return {
        details: { displayContent: listing },
        content: `Ambiguous symbol "${symbolQuery}". Multiple matches:\n${listing}\nUse dot notation (e.g. "ClassName.methodName") or a more specific name.`,
        outcome: "error",
      };
    }
    case "not-found": {
      const listing = result.available
        .map((s) => `  ${s.name} (${s.kind}): lines ${s.startLine}-${s.endLine}`)
        .join("\n");
      const warning = `[Warning: symbol "${symbolQuery}" not found. Available symbols:\n${listing}\nFalling back to normal read.]\n`;
      return fallbackRead(allLines, totalLines, warning, page, seen);
    }
  }
}

/** The refusal of a binary file, which names the shell only for an agent that holds it. */
function binaryFileRefusal(filePath: string, has: CapabilityCheck | undefined): ToolResult {
  return {
    details: { displayContent: "" },
    content: `Cannot read '${filePath}': file appears to be binary. ${has?.("bash") === false ? "Its bytes cannot be shown as text." : "Use the bash tool to inspect binary files."}`,
    outcome: "error",
  };
}

async function readText(
  filePath: string,
  offset: number,
  limit: number,
  record: (sha256: string) => RecordCoverage,
  page: PageOptions,
  options: { map: boolean; symbol: string | undefined; summarize: boolean; signal: AbortSignal | undefined },
): Promise<ToolResult> {
  const file = await openFile(filePath);
  const supportsStructure = detectTreeSitterLanguage(filePath) !== null;
  const range = options.symbol
    ? { startLine: 1, endLine: DEFAULT_LINE_LIMIT }
    : { startLine: offset + 1, endLine: offset + limit };
  const acquired = supportsStructure
    ? decodeTextSnapshot(await file.arrayBuffer())
    : await readTextWindows(file.stream(), [range], options.signal);
  const { totalLines, sha256, binary } = acquired;
  const seen = record(sha256);

  if (binary) return binaryFileRefusal(filePath, page.has);

  if (options.summarize && "text" in acquired) {
    const summary = await summarizeStructure({ path: filePath, text: acquired.text });
    const rendered = summary && renderStructuralSummary(summary, filePath);
    // A summary that does not fit one result takes the plain window instead (ARCH-TOOLS-057).
    if (rendered && byteLength(rendered.text) <= page.budget) {
      await seen(rendered.retainedRows.map(([line]) => ({ start: line, end: line })));
      return {
        content: rendered.text,
        outcome: "ok",
        details: { displayContent: { text: rendered.displayText, startLine: 1 } },
      };
    }
  }

  if (options.symbol) {
    if ("text" in acquired) return readSymbol(filePath, acquired.lines, totalLines, options.symbol, seen, page);
    // SAFETY: readTextWindows maps the single supplied range to exactly one window, including at EOF.
    return fallbackRead(acquired.windows[0]!.lines, totalLines, NO_MAP_WARNING, page, seen);
  }

  const startIdx = Math.min(offset, totalLines);
  const endIdx = Math.min(startIdx + limit, totalLines);
  // SAFETY: readTextWindows maps the single supplied range to exactly one window, including at EOF.
  const lines = "text" in acquired ? acquired.lines.slice(startIdx, endIdx) : acquired.windows[0]!.lines;
  let fileMap: Promise<string | undefined> | undefined;
  const map = "text" in acquired ? {
    requested: options.map,
    text: () => {
      fileMap ??= generateFileMap({ path: filePath, text: acquired.text }).then((generated) => generated ? formatFileMap(generated, filePath) : undefined);
      return fileMap;
    },
  } : undefined;
  return readWindow({
    lines,
    startLine: startIdx + 1,
    totalLines,
    lead: startIdx > 0 ? `(Starting from line ${startIdx + 1} of ${totalLines} total lines)\n` : "",
    countsRest: true,
  }, page, seen, map);
}

async function readTextMultiRange(
  filePath: string,
  ranges: readonly LineRange[],
  record: (sha256: string) => RecordCoverage,
  page: PageOptions,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  const file = await openFile(filePath);
  const { windows, totalLines, sha256, binary } = await readTextWindows(file.stream(), ranges, signal);
  const seen = record(sha256);

  if (binary) return binaryFileRefusal(filePath, page.has);

  const first = pageRanges(windows, totalLines, page, false);
  // Cut notices are sized only when a range does not fit, so a result that fits keeps every byte for lines.
  const paged = first.cut ? pageRanges(windows, totalLines, page, true) : first;
  await seen(paged.covered);
  return { content: paged.text, outcome: "ok" };
}

const RANGE_SEPARATOR = "\n\n...\n\n";

function rangeLabel(range: LineRange): string {
  return range.endLine !== undefined ? `${range.startLine}-${range.endLine}` : `${range.startLine}`;
}

/** One notice for every range past the end of the file, so its size does not grow with their count. */
function beyondNotice(ranges: readonly LineRange[], totalLines: number): string {
  const [first] = ranges;
  if (first === undefined) return "";
  return ranges.length === 1
    ? `[Range ${rangeLabel(first)} is beyond end of file (${totalLines} lines total); skipped]`
    : `[${ranges.length} ranges from ${rangeLabel(first)} are beyond end of file (${totalLines} lines total); skipped]`;
}

/** One notice for every range that the output limit left out, so its size does not grow with their count. */
function notShownNotice(ranges: readonly LineRange[]): string {
  const [first] = ranges;
  const last = ranges.at(-1);
  if (first === undefined || last === undefined) return "";
  return ranges.length === 1
    ? `[Range ${rangeLabel(first)} not shown: the output limit was reached]`
    : `[${ranges.length} ranges not shown, ${rangeLabel(first)} through ${rangeLabel(last)}: the output limit was reached]`;
}

const noticeBytes = (notice: string) => notice.length === 0 ? 0 : byteLength(notice) + 1;

type RangeWindow = LineRange & { readonly lines: readonly string[] };

/** Page ranges in caller order from one budget. A range that does not fit ends at a whole line, and one notice lists
 *  every later range. With `reserveNotices`, each range leaves room for the notices that a cut there adds; without
 *  it, a cut returns only `cut: true`. */
function pageRanges(windows: readonly RangeWindow[], totalLines: number, page: PageOptions, reserveNotices: boolean) {
  const inFile = windows.filter((range) => range.startLine <= totalLines);
  const beyond = beyondNotice(windows.filter((range) => range.startLine > totalLines), totalLines);
  const blocks: string[] = [];
  const covered: LedgerLineRange[] = [];
  const result = (notices: readonly string[]) => [blocks.join(RANGE_SEPARATOR), ...notices, beyond].filter((part) => part.length > 0).join("\n");
  let remaining = page.budget - noticeBytes(beyond);
  for (const [index, range] of inFile.entries()) {
    const separator = blocks.length > 0 ? byteLength(RANGE_SEPARATOR) : 0;
    const last = range.startLine + range.lines.length - 1;
    // A cut here adds the output-limit notice and lists the later ranges, or, with no line shown, lists this one too.
    const cutNotices = Math.max(
      noticeBytes(outputLimitNotice(last, range.startLine, last)) + noticeBytes(notShownNotice(inFile.slice(index + 1))),
      noticeBytes(notShownNotice(inFile.slice(index))),
    );
    const room = remaining - separator - (reserveNotices ? cutNotices : 0);
    const fitted = fitLines(range.lines, range.startLine, page.raw, room, blocks.length === 0 ? { has: page.has } : undefined);
    if (fitted.shown < range.lines.length && !reserveNotices) return { text: "", covered: [], cut: true };
    if (fitted.shown > 0) covered.push({ start: range.startLine, end: range.startLine + fitted.shown - 1 });
    if (fitted.text.length > 0) blocks.push(fitted.text);
    if (fitted.shown < range.lines.length) {
      const shownAny = fitted.text.length > 0;
      const limit = shownAny ? outputLimitNotice(range.startLine + Math.max(fitted.shown, 1) - 1, range.startLine, last) : "";
      return { text: result([limit, notShownNotice(inFile.slice(shownAny ? index + 1 : index))]), covered, cut: true };
    }
    remaining -= separator + byteLength(fitted.text);
  }
  return { text: result([]), covered, cut: false };
}

const READ_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Absolute or relative path",
    },
    offset: {
      type: "number",
      description: "0-based first line",
    },
    limit: {
      type: "number",
      description: "Maximum lines to return",
    },
    map: {
      type: "boolean",
      description: "Add an outline of the file's symbols with their line ranges. Do not combine with symbol.",
    },
    symbol: {
      type: "string",
      description: "Read only this function, class, or other symbol; members use dot notation, as in Class.method.",
    },
  },
  required: ["path"],
} as const;

const searchProperties = searchDefinition.inputSchema.properties;
const SEARCH_KEYS = typeof searchProperties === "object" && searchProperties !== null
  ? Object.keys(searchProperties).filter((key) => !Object.hasOwn(READ_INPUT_SCHEMA.properties, key)) : [];

function searchRequested(input: Readonly<RuntimeToolInput>): boolean {
  return SEARCH_KEYS.some((key) => Object.hasOwn(input, key));
}

/** One text for both default-read behaviors, so the tool reads the same for
 *  every agent (ARCH-CONTEXT-018). */
const READ_DESCRIPTION = [
  "Read a file's contents; given a directory, read returns its entries. Each text line starts with its 1-based number and |, as in 42|const x = 1. Path suffixes select lines (path:5-16, path:50+20 for 20 lines from 50, path:5-16,960-973) or verbatim text without line numbers (path:raw); they combine, as in path:5-16:raw.",
  `Without a suffix or option, a read returns up to ${DEFAULT_LINE_LIMIT} lines or one result's size limit from line 1, or a large code file as a structural summary that names the elided line ranges to re-read.`,
  "Images (PNG, JPG, GIF, WebP) are returned as images.",
].join(" ");

interface ReadDefinitionOptions {
  /** A read without a selector or read option returns a large code file as
   *  its structural summary. False returns the file from its first line, up
   *  to the default line limit. True by default. */
  readonly structuralSummary?: boolean;
}

function createReadDefinition(options?: ReadDefinitionOptions): RuntimeTool {
  const structuralSummary = options?.structuralSummary ?? true;

  const definition: RuntimeTool = {
    name: "read",
    action: "file_read",
    description: READ_DESCRIPTION,
    inputSchema: READ_INPUT_SCHEMA,
    inputValidationSchema: { anyOf: [
      { ...READ_INPUT_SCHEMA, properties: { ...READ_INPUT_SCHEMA.properties, path: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] } } },
      { ...searchDefinition.inputSchema, required: ["path", "pattern"] },
    ] },
    // `limit` counts lines here, which another tool's `limit` need not (ARCH-TOOLS-069).
    inputKeySynonyms: new Map([["limit", ["max_lines"]]]),
    isConcurrencySafe: true,
    async prepareAdmission(input, context, signal) {
      signal?.throwIfAborted();
      if (searchRequested(input)) {
        const prepared = await prepareSearchPathInput(input, context);
        return { ...prepared, repair: {
          input: prepared.repair?.input ?? { ...input },
          notice: ["[Search arguments were supplied to read; searched the named path instead.]", prepared.repair?.notice].filter(Boolean).join("\n"),
        } };
      }
      const prepared = await prepareReadOnlyPathInput(input, context, "any", "read", (rawPath) => {
        const { path, sel } = splitPathAndSel(rawPath);
        return { path, suffix: sel === undefined ? "" : `:${sel}`, valid: sel === undefined || parseSel(sel).kind !== "none" };
      }, signal);
      const normalized = prepared.repair?.input ?? input;
      if (typeof input.symbol !== "string" || input.symbol.length === 0 || (input.offset === undefined && input.limit === undefined)) return prepared;
      const { offset, limit, ...symbolInput } = normalized;
      return { ...prepared, repair: {
        input: symbolInput,
        notice: [prepared.repair?.notice, `[Read symbol '${input.symbol}'; ignored ${[offset !== undefined ? "offset" : "", limit !== undefined ? "limit" : ""].filter(Boolean).join(" and ")}.]`].filter(Boolean).join("\n"),
      } };
    },
    async execute(input: RuntimeToolInput, context: DispatchedToolContext) {
      if (searchRequested(input)) return searchDefinition.execute(input, context);
      const budget = context.outputByteBudget ?? TOOL_RESULT_MAX_BYTES;
      if (Array.isArray(input.path) && input.path.every((path): path is string => typeof path === "string")) {
        return executePathBatch(input.path, (path, share) => definition.execute({ ...input, path }, { ...context, outputByteBudget: share }), budget);
      }
      if (typeof input.path === "string") {
        const directory = splitPathAndSel(input.path).path;
        if (await hasKind(await toolPathOf(context, directory), "directory")) {
          const result = await listDefinition.execute({ path: directory, offset: input.offset, limit: input.limit }, context);
          return { ...result, content: `[Path '${directory}' is a directory; listed its contents instead.]\n${result.content}` };
        }
      }
      const resolved = await resolveReadInput(input, context);
      if ("error" in resolved) return resolved.error;

      const { resolvedPath, ext, offset, limit, hasMap, symbol, raw, multiRanges, rawPath, summarize } = resolved;
      const record = (sha256: string) => coverageRecorder(context, resolvedPath, sha256);

      const page: PageOptions = { budget, raw, has: context.capabilities };

      try {
        if (isImageExtension(ext)) return await readImage(resolvedPath, context.executionCwd);
        if (multiRanges) return await readTextMultiRange(resolvedPath, multiRanges, record, page, context.signal);
        return await readText(resolvedPath, offset, limit, record, page, {
          map: hasMap,
          symbol,
          summarize: structuralSummary && summarize,
          signal: context.signal,
        });
      } catch (err) {
        if (context.signal?.aborted) {
          return { content: `Read of '${rawPath}' was interrupted before it could complete.`, outcome: "interrupted" };
        }
        const msg = errorMessage(err);
        // The model's own tool outcome, which its durable tool result holds.
        log.debug("failed to read file", { path: rawPath, error: msg, outcome: "error" });
        const hint = errnoCode(err) === "ENOENT" ? await missingPathHint(context, resolvedPath, "any") : "";
        return { details: { displayContent: hint.trim() }, content: `Failed to read '${rawPath}': ${msg}. Common causes: file does not exist, permission denied (the user may need to grant access), or the path points at a directory. ${context.capabilities?.("list") === false ? "Check" : "Use list to diagnose"} path spelling or directory structure, then read a specific file. Do not retry blindly; diagnose first.${hint}`, outcome: "error" };
      }
    },
  };
  return definition;
}

export const readDefinition = createReadDefinition();

/** The read tool of an agent of a workflow, which reads whole files. */
export const wholeFileReadDefinition = createReadDefinition({ structuralSummary: false });
