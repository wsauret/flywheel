/**
 * Line selection and omission markers for shell observations. A rule only
 * chooses which real lines to keep; `renderShellLines` is the one writer of
 * inline omission markers, so every dropped run is marked where it occurred
 * and counted against the command's real output.
 */

/** Output the capture did not keep, between the head and the tail. A
 *  `lines` gap holds whole lines; a `characters` gap cuts through one line,
 *  because no line boundary fell inside the captured window. */
export interface ShellGap {
  readonly unit: "lines" | "characters";
  readonly count: number;
}

/** The real lines of one command's output, in order, around an optional gap. */
export interface ShellLines {
  readonly head: readonly string[];
  readonly gap?: ShellGap;
  readonly tail: readonly string[];
}

export interface RenderedShellLines {
  readonly output: string;
  /** Whether a rule dropped any real line. A capture gap alone does not count. */
  readonly compressed: boolean;
}

/** Where one real line sits in the output: its number, the bytes before it,
 *  and the bytes after it, which are infinite for a line before a capture gap. */
interface LinePlace {
  /** The line's number among the captured lines, from 0. */
  readonly index: number;
  readonly before: number;
  readonly after: number;
}

/** Keeps one real line at its place in the output. */
type KeepRule = (line: string, place: LinePlace) => boolean;

const BUN_TEST_PATTERN = /^bun\s+(run\s+)?test/;
// Bun prints one `(pass) <name>` record per passing test when stdout is not a terminal.
const PASSING_TEST_RECORD = /^\(pass\) /;
const ERROR_WARNING_PATTERN = /error|warning|warn/i;

const TEST_RUNNER_THRESHOLD_LINES = 200;
// The per-result cap of tool output is 30,000 UTF-8 bytes (`limitOutput`), so
// output up to this size reaches the model whole with room left for the
// result's own exit, landing, and notice lines. A line count hid the decisive
// middle of long logs whose lines are short.
const GENERIC_THRESHOLD_BYTES = 28_000;
// The compressed view stays well inside the same cap with its problem lines.
const GENERIC_HEAD_BYTES = 6_000;
const GENERIC_TAIL_BYTES = 12_000;
// A ranked view spends the same room, mostly on the lines that match best.
const RANKED_HEAD_BYTES = 1_800;
const RANKED_TAIL_BYTES = 3_600;
const RANKED_LINES_BYTES = 12_600;
const RANKED_MAX_OUTPUT_BYTES = 128_000;

const keepAll: KeepRule = () => true;
const keepFailures: KeepRule = (line) => !PASSING_TEST_RECORD.test(line);
// The line that crosses into the tail window stays whole; `limitOutput` still bounds a huge one.
const keepHeadTailAndProblems = (headBytes: number, tailBytes: number): KeepRule => (line, { before, after }) =>
  before < headBytes || after < tailBytes || ERROR_WARNING_PATTERN.test(line);
const keepGeneric = keepHeadTailAndProblems(GENERIC_HEAD_BYTES, GENERIC_TAIL_BYTES);
const keepAroundRanked = keepHeadTailAndProblems(RANKED_HEAD_BYTES, RANKED_TAIL_BYTES);

/** Whether ordinary command output of `bytes` UTF-8 bytes, newlines included,
 *  reaches the model without compression. */
export function shownUncompressed(bytes: number): boolean {
  return bytes <= GENERIC_THRESHOLD_BYTES;
}

const lineBytes = (line: string): number => Buffer.byteLength(line) + 1;
const linesBytes = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + lineBytes(line), 0);

/** Visits `lines` in order, each with its place. `start` is the place of the
 *  first line, with `after` counting only the bytes that follow the last one. */
function visitLines(lines: readonly string[], start: LinePlace, visit: (line: string, place: LinePlace) => void): void {
  let { index, before } = start;
  let after = linesBytes(lines) + start.after;
  for (const line of lines) {
    const size = lineBytes(line);
    after -= size;
    visit(line, { index, before, after });
    before += size;
    index++;
  }
}

/** The line that stands in for `count` dropped lines or characters. */
export function omissionMarker(count: number, unit: ShellGap["unit"]): string {
  const noun = unit === "lines" ? (count === 1 ? "line" : "lines") : (count === 1 ? "character" : "characters");
  return `[... ${count} ${noun} omitted ...]`;
}

/** The rule for `view`. A capture gap means the output passed the capture
 *  window, which is far larger than the generic threshold. */
function keepRule(command: string, view: ShellLines, raw: boolean): KeepRule {
  if (raw) return keepAll;
  if (BUN_TEST_PATTERN.test(command)) {
    const lines = view.head.length + (view.gap?.unit === "lines" ? view.gap.count : 0) + view.tail.length;
    return lines <= TEST_RUNNER_THRESHOLD_LINES ? keepAll : keepFailures;
  }
  return view.gap === undefined && shownUncompressed(linesBytes(view.head) + linesBytes(view.tail)) ? keepAll : keepGeneric;
}

/** The lines that scores can choose from (ARCH-TOOLS-072): every line of
 *  `view`, when the generic rule would drop at least one and the whole output
 *  is captured and at most 128,000 bytes. Undefined for every other view. */
export function rankableLines(command: string, view: ShellLines, raw: boolean): readonly string[] | undefined {
  if (view.gap !== undefined || keepRule(command, view, raw) !== keepGeneric) return undefined;
  const lines = [...view.head, ...view.tail];
  if (linesBytes(lines) > RANKED_MAX_OUTPUT_BYTES) return undefined;
  let drops = false;
  visitLines(lines, { index: 0, before: 0, after: 0 }, (line, place) => { drops ||= !keepGeneric(line, place); });
  return drops ? lines : undefined;
}

/** Keeps a short head and tail, every error or warning line, and the lines
 *  with the highest scores, each with the lines beside it as far as they fit.
 *  A marker takes room too: thousands of scattered short lines would otherwise
 *  need more marker bytes than line bytes and pass the per-result cap, which
 *  then cuts problem lines out of the middle. */
function keepRanked(lines: readonly string[], scores: readonly number[]): KeepRule {
  const kept: boolean[] = [];
  visitLines(lines, { index: 0, before: 0, after: 0 }, (line, place) => { kept.push(keepAroundRanked(line, place)); });
  const markerBytes = lineBytes(omissionMarker(lines.length, "lines"));
  const dropped = (index: number): boolean => kept[index] === false;
  let room = RANKED_LINES_BYTES;
  const take = (index: number): boolean => {
    const line = lines[index];
    if (line === undefined) return false;
    if (!dropped(index)) return true;
    // Keeping a line splits its dropped run in two, shortens it, or ends it.
    const markers = Number(dropped(index - 1)) + Number(dropped(index + 1)) - 1;
    const bytes = lineBytes(line) + markers * markerBytes;
    if (bytes > room) return false;
    kept[index] = true;
    room -= bytes;
    return true;
  };
  const best = scores.map((score, index) => ({ score, index })).filter(({ index }) => lines[index]?.trim()).toSorted((left, right) => right.score - left.score || left.index - right.index);
  for (const { index } of best) {
    if (!take(index)) continue;
    take(index - 1);
    take(index + 1);
  }
  return (_line, { index }) => kept[index] === true;
}

/** Renders the kept lines of `view` in order with one marker for each
 *  maximal dropped run. A line gap merges with the dropped runs that border
 *  it into one summed marker; a character gap always has its own marker.
 *  Every line is kept when `raw` is set. Test runners drop passing-test
 *  records from output of more than 200 real lines. Other commands keep
 *  output of at most 28,000 bytes whole, and above that a head, a tail, and
 *  error or warning lines. `scores`, one for each of the `rankableLines` of
 *  the same view, shorten that head and tail in favour of the best lines. */
export function renderShellLines(command: string, view: ShellLines, raw: boolean, scores?: readonly number[]): RenderedShellLines {
  const keep = scores === undefined ? keepRule(command, view, raw) : keepRanked([...view.head, ...view.tail], scores);
  const out: string[] = [];
  let dropped = 0;
  let compressed = false;
  const flush = (): void => {
    if (dropped > 0) out.push(omissionMarker(dropped, "lines"));
    dropped = 0;
  };
  const visit = (line: string, place: LinePlace): void => {
    if (keep(line, place)) {
      flush();
      out.push(line);
    } else {
      dropped++;
      compressed = true;
    }
  };
  visitLines(view.head, { index: 0, before: 0, after: view.gap === undefined ? linesBytes(view.tail) : Infinity }, visit);
  if (view.gap?.unit === "lines") {
    dropped += view.gap.count;
  } else if (view.gap) {
    flush();
    out.push(omissionMarker(view.gap.count, "characters"));
  }
  // A character count bounds the gap's bytes from below, which only widens the head window.
  const gapBytes = view.gap === undefined ? 0 : view.gap.unit === "characters" ? view.gap.count : Infinity;
  visitLines(view.tail, { index: view.head.length, before: linesBytes(view.head) + gapBytes, after: 0 }, visit);
  flush();
  return { output: out.join("\n"), compressed };
}
