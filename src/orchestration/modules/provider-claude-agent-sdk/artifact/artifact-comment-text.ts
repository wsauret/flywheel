// The text that the engine's model reads from a comments read is an external boundary (engine 2.1.332). The engine
// strips the structured result of each artifact tool when it creates it, so each comment's text is empty there, and
// its author and its thread's anchor are gone. The text keeps them inside one fenced block:
//
//   === BEGIN ARTIFACT COMMENTS <nonce> - <preamble> ===     (an em dash in place of "-")
//   [names]                                                   (optional; one row per person)
//   Thread <uuid>
//     open; Claude: activated; carried from an earlier version; created <date>   (parts joined by a middle dot)
//     [location] <artifact text>                              (optional marker rows)
//     [<author label>, sent to you - <time>]                  (one header per comment)
//         <nonce>| <one line of the comment's text>
//   === END ARTIFACT COMMENTS <nonce> ===
//
// Blocks are separated by blank lines. The engine opens every line of viewer or artifact text after the first line of
// a marker row with "<nonce>| ", so only the engine writes a row that does not start with it.
//
// The structured result stays the source of truth for ids and state. A thread's rows in the text must agree with its
// structured record row by row, and a comment header pairs with the structured comment at the same position. A thread
// that disagrees, that holds a row this grammar does not know, or whose text the engine elided at its size cap has no
// shown text: the parse fails closed for that thread.

/** The fields of one structured comment that its header row states. */
interface CommentRecord {
  readonly role?: string;
  readonly created_at?: string;
  readonly sent_to_claude?: boolean;
  readonly sent_by_viewer?: boolean;
  readonly awaiting_reply?: boolean;
}

/** The fields of one structured thread that its rows state. */
export interface ThreadRecord {
  readonly id: string;
  readonly resolved: boolean;
  readonly claude_activated: boolean;
  readonly carried?: boolean;
  readonly comments: readonly CommentRecord[];
}

/** What the text shows of one thread: its marker rows, as "marker: text" lines, and each comment's author label and
 *  text, in the order of the thread's structured comments. */
export interface ShownThread {
  readonly anchor?: string;
  readonly comments: readonly { readonly author: string; readonly text: string }[];
}

const BEGIN = /^=== BEGIN ARTIFACT COMMENTS ([0-9a-f]{8}) \u2014 .* ===$/gmu;
const END = /^=== END ARTIFACT COMMENTS ([0-9a-f]{8}) ===$/gmu;
const THREAD = /^Thread ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const MARKER = /^ {2}\[(on page|location|anchor detail|on text|anchored at|region of|anchored element|inside region)\] (.*)$/u;
const HEADER = /^ {2}\[(?<who>.+?)(?<sent>, sent to you|, sent to Claude by someone else)?(?<awaiting> \u2014 awaiting reply)?(?<unreadable>, addressed-to-Claude status unreadable)?(?: \u2014 (?<at>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}))?\]$/u;
/** The rows that the engine writes in place of text that it could not give. */
const WITHHELD = /elided|size cap|could not be read/u;
/** The notes after the threads that name threads the text leaves out, which the structured result still lists. */
const OMISSION_NOTE = /^\[(\d+ more threads? not listed|some comment threads could not be read) /u;
/** The engine shows a comment's time only when it passes this test of its own. */
const SHOWN_TIME = /^[0-9T:.\-+Z ]{1,40}$/u;
const CARRIED = "carried from an earlier version";
const STATUS_EXTRA = /^(created \d{4}-\d{2}-\d{2}|moved \d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/u;

/**
 * The threads of `threads` that the read's `text` shows in full and in agreement with their structured records, by
 * thread id. A thread that the text leaves out or that fails a check is absent. The whole text shows no thread when
 * it holds not exactly one BEGIN line and one END line with the same nonce, names a thread that `threads` does not
 * hold, or holds a row outside the threads that this grammar does not know.
 */
export function shownThreads(text: string, threads: readonly ThreadRecord[]): ReadonlyMap<string, ShownThread> {
  const shown = new Map<string, ShownThread>();
  const fenced = fencedBlocks(text);
  if (fenced === undefined) return shown;
  const { nonce, blocks } = fenced;
  const textRow = new RegExp(`^ {6}${nonce}\\| (.*)$`, "u");
  const nameRow = new RegExp(`^ {2}\\S{8} ${nonce}\\| `, "u");
  const records = new Map(threads.map((thread) => [thread.id, thread]));
  // A thread that fails, or that the text shows twice, stays out of `shown`.
  const failed = new Set<string>();
  for (const block of blocks) {
    const [first = "", ...rest] = block;
    if (first === "[names]" && rest.every((row) => nameRow.test(row))) continue;
    if (OMISSION_NOTE.test(first) && rest.length === 0) continue;
    const id = THREAD.exec(first)?.[1];
    const record = id === undefined ? undefined : records.get(id);
    if (id === undefined || record === undefined) return new Map();
    if (failed.has(id) || shown.has(id)) {
      failed.add(id);
      shown.delete(id);
      continue;
    }
    const thread = shownThread(rest, record, nonce, textRow);
    if (thread === undefined) failed.add(id);
    else shown.set(id, thread);
  }
  return shown;
}

/** The nonce of the text's one fenced block and the block's lines, grouped at blank lines. */
function fencedBlocks(text: string): { readonly nonce: string; readonly blocks: readonly (readonly string[])[] } | undefined {
  const begins = [...text.matchAll(BEGIN)];
  const ends = [...text.matchAll(END)];
  const [begin] = begins;
  const [end] = ends;
  if (begins.length !== 1 || ends.length !== 1 || begin?.[1] === undefined || end?.[1] !== begin[1] || end.index < begin.index) return undefined;
  const blocks: string[][] = [[]];
  for (const line of text.slice(begin.index + begin[0].length + 1, end.index).split("\n")) {
    if (line === "") blocks.push([]);
    else blocks.at(-1)?.push(line);
  }
  return { nonce: begin[1], blocks: blocks.filter((block) => block.length > 0) };
}

/** The thread that the rows after its `Thread` line show, or undefined when a row disagrees with `record`. */
function shownThread(rows: readonly string[], record: ThreadRecord, nonce: string, textRow: RegExp): ShownThread | undefined {
  if (!statusAgrees(rows[0], record)) return undefined;
  let next = 1;
  /** The lines of viewer or artifact text from row `next` on. */
  const textLines = (): string[] => {
    const lines: string[] = [];
    for (let line = textRow.exec(rows[next] ?? ""); line?.[1] !== undefined; line = textRow.exec(rows[next] ?? "")) {
      lines.push(line[1]);
      next += 1;
    }
    return lines;
  };
  const anchor: string[] = [];
  for (let marker = MARKER.exec(rows[next] ?? ""); marker?.[1] !== undefined && marker[2] !== undefined; marker = MARKER.exec(rows[next] ?? "")) {
    next += 1;
    // The engine opens the marker's text with the nonce when the text starts with a bracket.
    const first = marker[2].startsWith(`${nonce}| `) ? marker[2].slice(nonce.length + 2) : marker[2];
    anchor.push(`${marker[1]}: ${[first, ...textLines()].join("\n")}`);
  }
  const comments: { readonly author: string; readonly text: string }[] = [];
  for (const comment of record.comments) {
    const header = HEADER.exec(rows[next] ?? "")?.groups;
    if (header?.["who"] === undefined || !headerAgrees(header, comment)) return undefined;
    next += 1;
    const lines = textLines();
    if (lines.length === 0) return undefined;
    if (rows[next]?.startsWith("      [presence when sent] ")) next += 1;
    comments.push({ author: header["who"], text: lines.join("\n") });
  }
  if (next !== rows.length) return undefined;
  return { ...(anchor.length === 0 ? {} : { anchor: anchor.join("\n") }), comments };
}

/** Whether a thread's status row states its structured resolution, activation, and carry. */
function statusAgrees(row: string | undefined, record: ThreadRecord): boolean {
  if (row?.startsWith("  ") !== true) return false;
  const [state, activation, ...extras] = row.slice(2).split(" \u00b7 ");
  const resolved = state === "open" ? false : state === "resolved" || state === "resolved (by Claude)" ? true : undefined;
  const activated = activation === "Claude: activated" ? true : activation?.startsWith("Claude: NOT activated (") === true && activation.endsWith(")") ? false : undefined;
  return resolved === record.resolved
    && activated === record.claude_activated
    && extras.includes(CARRIED) === (record.carried === true)
    && extras.every((extra) => extra === CARRIED || STATUS_EXTRA.test(extra));
}

/** Whether a comment header states its structured comment's time, its sending to Claude, and Claude's authorship. */
function headerAgrees(header: { readonly [group: string]: string | undefined }, comment: CommentRecord): boolean {
  const who = header["who"] ?? "";
  const at = comment.created_at !== undefined && SHOWN_TIME.test(comment.created_at) ? comment.created_at.slice(0, 16) : undefined;
  const sent = comment.sent_to_claude === true ? comment.sent_by_viewer === false ? ", sent to Claude by someone else" : ", sent to you" : undefined;
  return !WITHHELD.test(who)
    && header["unreadable"] === undefined
    && header["at"] === at
    && header["sent"] === sent
    && (header["awaiting"] !== undefined) === (comment.awaiting_reply === true)
    && who.startsWith("Claude (via ") === (comment.role === "assistant");
}
