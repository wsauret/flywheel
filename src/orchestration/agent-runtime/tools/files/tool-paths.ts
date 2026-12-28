import { existsSync, readdirSync, realpath, statSync, type Stats } from "node:fs";
import { exists, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";

import { launderToolError } from "../../../../infra/substrate/output/output-formatter.js";
import { resultDisplayText } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js";
import { FLYWHEEL_DIR_NAME } from "../../../../infra/platform/files/project-state-directory.js";
import { movedDataPath, type MovedDataPath } from "../../../workspace-state/former-data-folder.js";
import { listFiles } from "./ripgrep.js";
import type { RuntimeToolInput, ToolAdmissionContext, ToolPathReader, ToolResult } from "../types.js";

// Shell metacharacters that terminal drag-and-drop backslash-escapes. Deliberately
// excludes alphanumerics so Windows path separators (\Users) are never collapsed.
const SHELL_ESCAPE_RE = /\\([ !"#$&'()*;<>?[\]^`{|}~])/g;
const SPACE_SEPARATORS_RE = /\p{Zs}/gu;
const HAS_SPACE_SEPARATOR_RE = /\p{Zs}/u;

export function unescapeShellPath(rawPath: string): string {
  return rawPath.replace(SHELL_ESCAPE_RE, "$1");
}

function foldSpaceSeparators(value: string): string {
  return value.replace(SPACE_SEPARATORS_RE, " ");
}

type EntryKind = "file" | "directory" | "other";

/** What the reading of a path asks the file system. The reading is written once over it, so a caller that waits and
 *  one that cannot never read one spelling as two files. */
interface PathProbe {
  exists(path: string): Effect.Effect<boolean>;
  /** The names in a directory, or none when it cannot be read. */
  entries(directory: string): Effect.Effect<readonly string[]>;
  /** Undefined when nothing can be read at the path. */
  kind(path: string): Effect.Effect<EntryKind | undefined>;
}

const entryKind = (stats: Stats): EntryKind => stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other";

/** Asks on the calling thread, which waits for the disk. */
const blockingProbe: PathProbe = {
  exists: (path) => Effect.sync(() => existsSync(path)),
  entries: (directory) => Effect.sync(() => { try { return readdirSync(directory); } catch { return []; } }),
  kind: (path) => Effect.sync(() => { try { return entryKind(statSync(path)); } catch { return undefined; } }),
};

/** Asks with no file call on the calling thread. */
const waitingProbe: PathProbe = {
  exists: (path) => Effect.promise(() => exists(path)),
  entries: (directory) => Effect.promise(() => readdir(directory).catch(() => [])),
  kind: (path) => Effect.promise(() => stat(path).then(entryKind, () => undefined)),
};

/** Recover an existing path only when every missing segment has one visually
 * equivalent Unicode-space spelling. Exact segments always retain priority.
 * `path` itself does not exist. */
const uniqueSpaceEquivalent = Effect.fnUntraced(function* (probe: PathProbe, path: string) {
  let current = dirname(path);
  const missing = [basename(path)];
  while (current !== dirname(current) && !(yield* probe.exists(current))) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  for (const [index, segment] of missing.entries()) {
    const exact = join(current, segment);
    // The walk above found the first segment missing. A later one can exist below a segment that was respelled.
    if (index > 0 && (yield* probe.exists(exact))) {
      current = exact;
      continue;
    }
    if (!HAS_SPACE_SEPARATOR_RE.test(segment)) return undefined;
    const folded = foldSpaceSeparators(segment);
    const [match, ...others] = (yield* probe.entries(current)).filter((entry) => foldSpaceSeparators(entry) === folded);
    if (match === undefined || others.length > 0) return undefined;
    current = join(current, match);
  }
  return (yield* probe.exists(current)) ? current : undefined;
});

/** The home-directory reading of a leading `~`. A path that exists as written under `cwd`, such as a
 *  project folder named `~`, is already a valid value and keeps its literal meaning. The literal
 *  first segment must exist itself: `resolve` folds `~/..` away lexically, while the file system
 *  refuses to walk through a missing `~`. */
const homePath = Effect.fnUntraced(function* (probe: PathProbe, cwd: string, rawPath: string) {
  if (!rawPath.startsWith("~")) return undefined;
  const [literalFirst = rawPath] = rawPath.split(process.platform === "win32" ? /[\\/]/ : "/");
  if ((yield* probe.exists(join(cwd, literalFirst))) && (yield* probe.exists(resolve(cwd, rawPath)))) return undefined;
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/") || (process.platform === "win32" && rawPath.startsWith("~\\"))) return join(homedir(), rawPath.slice(2));
  return undefined;
});

const placed = (cwd: string, path: string): string => isAbsolute(path) ? resolve(path) : resolve(cwd, path);

const pathReading = Effect.fnUntraced(function* (probe: PathProbe, cwd: string, rawPath: string) {
  const expanded = (yield* homePath(probe, cwd, rawPath)) ?? rawPath;
  const literal = placed(cwd, expanded);
  // Defensive: dragging a file into the terminal inserts a shell-escaped path
  // (e.g. "Screenshot\ 2026.png"). The real filename has no backslashes, so the
  // literal read fails. If an unescaped variant exists on disk, prefer it. Gated
  // on existence so legitimately backslashed filenames are left untouched.
  const unescaped = unescapeShellPath(expanded);
  const escaped = unescaped !== expanded;
  // Only an escape or a space separator gives a path a second reading, so any other path costs no file call.
  if (!escaped && !HAS_SPACE_SEPARATOR_RE.test(literal)) return literal;
  if (yield* probe.exists(literal)) return literal;
  const equivalent = yield* uniqueSpaceEquivalent(probe, literal);
  if (equivalent !== undefined) return equivalent;
  if (!escaped) return literal;
  const literalUnescaped = placed(cwd, unescaped);
  if (yield* probe.exists(literalUnescaped)) return literalUnescaped;
  return (yield* uniqueSpaceEquivalent(probe, literalUnescaped)) ?? literal;
});

/**
 * Normalize a tool path argument. Absolute paths are passed through; relative
 * paths resolve against the agent's cwd. It asks the file system on the calling
 * thread, so a caller that can wait uses `toolPathOf`.
 *
 * No containment check: agent tools run with the user's process permissions,
 * and bash can trivially fetch anything reachable on the filesystem. A path-
 * string sandbox here would be theater, not a boundary. Real isolation must
 * happen at process spawn (sandbox-exec, bwrap, container) if ever needed.
 */
export function resolveToolPath(cwd: string, rawPath: string): string {
  return Effect.runSync(pathReading(blockingProbe, cwd, rawPath));
}

const readToolPath: ToolPathReader = (root, rawPath) => Effect.runPromise(pathReading(waitingProbe, root, rawPath));

/** The reader of one tool call. It holds each reading from its first use, so the call opens the file that its gates
 *  judged, also when another call changes the names around that file in between. */
export function createToolPathReader(): ToolPathReader {
  const readings = new Map<string, Promise<string>>();
  return (root, rawPath) => {
    const key = `${root}\0${rawPath}`;
    const reading = readings.get(key) ?? readToolPath(root, rawPath);
    readings.set(key, reading);
    return reading;
  };
}

/** The path that `rawPath` names below `root` (`resolveToolPath`), as this call read it first, with no file call on the
 *  calling thread. */
export function toolPathOf(context: Pick<ToolAdmissionContext, "executionCwd" | "readToolPath">, rawPath: string, root = context.executionCwd): Promise<string> {
  return (context.readToolPath ?? readToolPath)(root, rawPath);
}

/** What a read-side tool needs to exist at a path it was given. */
export type PathKind = "file" | "directory" | "any";

type MissingPathRecovery =
  | { readonly kind: "healed"; readonly path: string }
  | { readonly kind: "missing"; readonly suggestions: readonly string[]; readonly ambiguous?: boolean };

const SUGGESTION_LIMIT = 5;
const LOOKUP_DEPTH = 12;
const LOOKUP_ENTRY_LIMIT = 1000;
const LOOKUP_TIMEOUT_MS = 2_000;
// Words shorter than this ("src", "ts", "v2") match too many unrelated names.
const MIN_NAME_WORD_LENGTH = 4;

interface Walk {
  readonly entries: readonly string[];
  /** False when the walk stopped early, so the entries prove no uniqueness. */
  readonly complete: boolean;
}

async function walk(scope: ToolAdmissionContext, options: { path: string; pattern?: string; include?: "directories"; depth?: number }, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<Walk> {
  try {
    const result = await listFiles({
      ...options,
      gitignore: true,
      hidden: false,
      limit: LOOKUP_ENTRY_LIMIT,
      timeoutMs,
      protectedTraversalRoots: scope.protectedTraversalRoots,
    });
    return { entries: result.entries, complete: !result.truncated && !result.entryLimitReached && result.traversalIssues === 0 };
  } catch {
    // The lookup only improves an error the caller already has; a walk that
    // times out or cannot load the native addon leaves that error unchanged.
    return { entries: [], complete: false };
  }
}

const fits = (found: EntryKind | undefined, kind: PathKind): boolean => found !== undefined && (kind === "any" || found === kind);

export async function hasKind(path: string, kind: PathKind): Promise<boolean> {
  return fits(await Effect.runPromise(waitingProbe.kind(path)), kind);
}

async function filterAsync<Value>(values: readonly Value[], keep: (value: Value) => Promise<boolean>): Promise<Value[]> {
  const kept = await Promise.all(values.map(keep));
  return values.filter((_, index) => kept[index]);
}

/** The asynchronous twin of `realpathSync`. On Windows, `realpath` of `node:fs/promises` is that of the operating
 *  system instead, which names a substituted drive differently than the protected roots do. */
const realPathOf = promisify(realpath);

export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/**
 * Whether an existing path may be offered to the model or substituted for its
 * input. The walker follows symlinks, so a path below `scopeRoot`, the
 * execution directory by default, can lead outside it.
 */
async function admissible(scope: ToolAdmissionContext, path: string, scopeRoot = scope.executionCwd): Promise<boolean> {
  const [real, top] = await Promise.all([realPathOf(path), realPathOf(scopeRoot)]);
  return within(real, top) && !(scope.protectedTraversalRoots ?? []).some((root) => within(real, root));
}

/** Find exact basename matches below `directory`, without treating metacharacters as selectors. */
async function findLiteral(scope: ToolAdmissionContext, directory: string, name: string): Promise<Walk> {
  // The native layer rewrites escaped glob syntax (`[{]` breaks brace
  // balancing), so metacharacters match any character and only exact hits stay.
  const glob = name.replace(/[*?[\]{}!]/g, "?");
  const entries: string[] = [];
  const pending = [directory];
  const deadline = Date.now() + LOOKUP_TIMEOUT_MS;
  const frontierPattern = Array.from({ length: LOOKUP_DEPTH }, () => "*").join("/");
  for (let index = 0; index < pending.length; index++) {
    // SAFETY: this loop visits only indices below the array's current length.
    const root = pending[index]!;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || pending.length > LOOKUP_ENTRY_LIMIT) return { entries, complete: false };
    // The native walk reports completion at its depth cap. Continue each
    // frontier under the same lookup budget to prove basename uniqueness.
    const [found, frontier] = await Promise.all([
      walk(scope, { path: root, pattern: `**/${glob}`, depth: LOOKUP_DEPTH }, remaining),
      walk(scope, { path: root, include: "directories", pattern: frontierPattern, depth: LOOKUP_DEPTH }, remaining),
    ]);
    entries.push(...found.entries
      .map((entry) => entry.replace(/\/$/, ""))
      .filter((entry) => entry === name || entry.endsWith(`/${name}`))
      .map((entry) => join(root, entry)));
    if (!found.complete || !frontier.complete || entries.length > LOOKUP_ENTRY_LIMIT) return { entries, complete: false };
    pending.push(...await filterAsync(frontier.entries.map((entry) => join(root, entry)), (path) => admissible(scope, path)));
  }
  return { entries, complete: true };
}

async function nearestExistingDirectory(path: string, stop: string): Promise<string> {
  let current = path;
  while (current !== stop && !await hasKind(current, "directory")) current = dirname(current);
  return current;
}

function nameWords(name: string): ReadonlySet<string> {
  const stem = name.replace(/\/$/, "").replace(/\.[^.]*$/, "");
  return new Set(stem.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((word) => word.toLowerCase()).filter((word) => word.length >= MIN_NAME_WORD_LENGTH));
}

/** The cwd-relative POSIX spelling of `path` that a repaired input carries; "." for the execution directory itself. */
export function inputPath(cwd: string, path: string): string {
  return relative(cwd, path).split(sep).join("/") || ".";
}

async function displayPath(cwd: string, path: string): Promise<string> {
  const shown = relative(cwd, path).split(sep).join("/");
  return await hasKind(path, "directory") ? `${shown}/` : shown;
}

/**
 * Look for the path a read-side tool (read, list, search) meant when
 * `resolvedPath` does not exist. Only paths inside the execution directory are
 * considered.
 *
 * Every candidate comes from a gitignore-aware walk that skips hidden and
 * ignored paths and stops at fixed time and entry budgets:
 * - same name: the requested basename anywhere below the execution directory;
 * - same stem: the requested name with another extension in its own directory.
 *
 * Candidates that resolve outside the execution directory or inside a
 * protected root are dropped. Returns `healed` only when exactly one existing
 * path of the wanted kind remains and its lookup completed, including any
 * deeper directory frontiers that could hold a competing basename.
 * Otherwise returns
 * `missing` with up to five display paths: the requested name with another
 * extension in the requested directory, the candidates, then children of the
 * nearest existing parent whose names share a word with the requested name.
 *
 * A path outside the execution directory but inside its parent is never
 * healed: it is offered, rebased under the execution directory, only when
 * that rebased path exists (`/repo/src/a.ts` for `/repo/project/src/a.ts`).
 */
async function recoverMissingPath(scope: ToolAdmissionContext, resolvedPath: string, kind: PathKind, projectCandidate?: string): Promise<MissingPathRecovery> {
  const cwd = scope.executionCwd;
  const usable = async (path: string) => await hasKind(path, kind) && await admissible(scope, path);
  const requested = relative(cwd, resolvedPath);
  if (requested === "" || requested === ".." || requested.startsWith(`..${sep}`) || isAbsolute(requested)) {
    const rebased = rebasedUnderCwd(cwd, resolvedPath);
    return { kind: "missing", suggestions: rebased !== undefined && await usable(rebased) ? [await displayPath(cwd, rebased)] : [] };
  }

  const parent = await nearestExistingDirectory(dirname(resolvedPath), cwd);
  const name = basename(resolvedPath);
  const [sameName, siblings] = await Promise.all([
    findLiteral(scope, cwd, name),
    walk(scope, { path: parent, depth: 1 }),
  ]);

  const otherExtensions = parent === dirname(resolvedPath) ? await sameStemSiblings(parent, name) : [];
  // The sibling walk enforces the same ignore rules as basename discovery.
  const allowedSiblings = new Set(siblings.entries.map((entry) => join(parent, entry.replace(/\/$/, ""))));
  const fitting = await filterAsync([...otherExtensions.filter((path) => allowedSiblings.has(path)), ...sameName.entries], usable);
  const candidates = [...new Set([...fitting, ...(projectCandidate ? [projectCandidate] : [])])];
  const complete = sameName.complete && siblings.complete;

  const [only] = candidates;
  if (only !== undefined && candidates.length === 1 && complete) return { kind: "healed", path: only };

  const words = nameWords(name);
  const similar = siblings.entries
    .map((entry) => ({ path: join(parent, entry), shared: [...nameWords(entry)].filter((word) => words.has(word)).length }))
    .filter((sibling) => sibling.shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .map((sibling) => sibling.path);
  const suggested = [...new Set([...candidates, ...await filterAsync(similar, (path) => admissible(scope, path))])].slice(0, SUGGESTION_LIMIT);
  return { kind: "missing", ambiguous: candidates.length > 1 || !complete, suggestions: await Promise.all(suggested.map((path) => displayPath(cwd, path))) };
}

// An extension a sibling may carry instead of the requested one: none, or one plain extension of up to 32 characters.
const PLAIN_EXTENSION = /^(\.[\p{L}\p{N}_+~#-]{1,32})?$/u;

/** The entries of `directory` that are `name` with another extension or none: `app.tsx` and `app` for `app.ts`. */
async function sameStemSiblings(directory: string, name: string): Promise<string[]> {
  const stem = basename(name, extname(name));
  return (await Effect.runPromise(waitingProbe.entries(directory)))
    .filter((entry) => entry !== name && basename(entry, extname(entry)) === stem && PLAIN_EXTENSION.test(extname(entry).normalize("NFC")))
    .map((entry) => join(directory, entry));
}

/** `resolvedPath`, which lies inside the parent of `cwd` but outside `cwd`, rebased from that parent onto `cwd`. */
function rebasedUnderCwd(cwd: string, resolvedPath: string): string | undefined {
  const fromParent = relative(dirname(cwd), resolvedPath);
  if (fromParent === "" || fromParent === ".." || fromParent.startsWith(`..${sep}`) || isAbsolute(fromParent)) return undefined;
  return join(cwd, fromParent);
}

/** The line a read-side tool appends to its not-found error for `resolvedPath`, or "" when nothing is close. */
export async function missingPathHint(context: ToolAdmissionContext, resolvedPath: string, kind: PathKind): Promise<string> {
  const recovery = await recoverMissingPath(context, resolvedPath, kind);
  const suggestions = recovery.kind === "healed" ? [await displayPath(context.executionCwd, recovery.path)] : recovery.suggestions;
  if (suggestions.length === 0) return "";
  return suggestions.length === 1 ? `\nDid you mean ${suggestions[0]}?` : `\nDid you mean one of these existing paths? ${suggestions.join(", ")}`;
}

/** An input repair: the replacement input and the notice that leads the tool result. */
export interface PathInputRepair {
  readonly repair?: { readonly input: RuntimeToolInput; readonly notice: string };
  /** The new path of an input that named the project's former data folder. A
   *  call with several of them tells the agent once (`movedDataNotice`). */
  readonly movedTo?: string;
  /** No unique target was established, so a search must not widen instead. */
  readonly ambiguous?: boolean;
  readonly reservedPaths?: readonly string[];
}

type PathSplit = (rawPath: string) => { readonly path: string; readonly suffix: string; readonly valid?: boolean };
const wholePath: PathSplit = (path) => ({ path, suffix: "" });

async function projectPathCandidate(context: ToolAdmissionContext, requested: string, kind: PathKind, literal = false): Promise<string | undefined> {
  if (context.projectRoot === undefined || isAbsolute(requested) || requested.startsWith("~")) return undefined;
  const root = resolve(context.projectRoot);
  const candidate = literal ? resolve(root, requested) : await toolPathOf(context, requested, root);
  return within(candidate, root) && await hasKind(candidate, kind) && await admissible({ ...context, executionCwd: root }, candidate) ? candidate : undefined;
}

/** One path of a path list. */
export interface ListedPath {
  /** As the list spells it, with its selector. */
  readonly written: string;
  /** The file or directory that it names. */
  readonly path: string;
  /** It named the project's former data folder, and `path` is its place now. */
  readonly moved: boolean;
}

/**
 * Read an existing path list without choosing between valid separator
 * interpretations. An exact existing path, including a valid selector, wins.
 * A path in the project's former data folder counts as its place now.
 * Lookup work is bounded; uncertainty refuses rather than selecting a prefix.
 */
export async function existingPathList(raw: string, context: ToolAdmissionContext, kind: PathKind, split: PathSplit = wholePath): Promise<readonly ListedPath[] | undefined> {
  const named = async (written: string, path: string): Promise<ListedPath> => {
    const moved = await movedInputOf(context, path);
    return { written, path: moved ?? await toolPathOf(context, path), moved: moved !== undefined };
  };
  const exact = split(raw);
  if (exact.valid !== false && await hasKind((await named(raw, exact.path)).path, kind)) return undefined;
  if (raw.startsWith("~")) return undefined;
  const boundaries = [...raw.matchAll(/[,\s]/g)].map((match) => match.index);
  const tooMany = () => new Error(`Path '${raw}' has too many possible separators. Send each path in a separate call.`);
  if (boundaries.length > LOOKUP_ENTRY_LIMIT) throw tooMany();
  let probes = 0;
  const memo = new Map<number, readonly (readonly ListedPath[])[]>();
  const visit = async (start: number): Promise<readonly (readonly ListedPath[])[]> => {
    if (start === raw.length) return [[]];
    const cached = memo.get(start);
    if (cached) return cached;
    const alternatives = new Map<string, readonly ListedPath[]>();
    const add = (paths: readonly ListedPath[]) => { alternatives.set(JSON.stringify(paths.map(({ written }) => written)), paths); };
    for (const end of [...boundaries.filter((boundary) => boundary >= start), raw.length]) {
      const part = raw.slice(start, end).trim();
      if (part.length === 0) {
        if (end < raw.length) for (const paths of await visit(end + 1)) add(paths);
      } else {
        if (++probes > LOOKUP_ENTRY_LIMIT) throw tooMany();
        const parsed = split(part);
        const member = await named(part, parsed.path);
        if (parsed.valid === false || !await hasKind(member.path, kind) || !await admissible(context, member.path, member.moved ? context.stateDir : undefined)) continue;
        if (end === raw.length) add([member]);
        else for (const paths of await visit(end + 1)) add([member, ...paths]);
      }
      if (alternatives.size > 1) break;
    }
    const result = [...alternatives.values()];
    memo.set(start, result);
    return result;
  };
  const alternatives = (await visit(0)).filter((parts) => parts.length > 1);
  if (alternatives.length > 1) throw new Error(`Path '${raw}' can name different path lists: ${alternatives.map((parts) => parts.map(({ written }) => `'${written}'`).join(", ")).join(" or ")}. Send each path in a separate call.`);
  const parts = alternatives[0];
  if (parts !== undefined && exact.valid !== false) {
    // Only literal whole paths compete with existing batch members. Basename
    // discovery drops written roots, so it cannot reinterpret a proven list.
    const whole = [...new Set((await Promise.all([
      Effect.runPromise(sessionPathFor(waitingProbe, context, exact.path, kind, waitingReading(context))),
      projectPathCandidate(context, exact.path, kind, true),
    ])).filter((path): path is string => path !== undefined))];
    if (whole.length > 0) throw new Error(`Path '${raw}' can name the existing path ${whole.map((path) => `'${path}${exact.suffix}'`).join(" or ")} or the path list ${parts.map(({ written }) => `'${written}'`).join(", ")}. Send one explicit path or each list member in a separate call.`);
  }
  return parts;
}

/**
 * Normalize read/list batches before admission. An exact path wins over its
 * possible separators. Every batch member must already exist inside the usual
 * healing scope; canonical targets let downstream gates inspect every member.
 */
export async function prepareReadOnlyPathInput(
  input: Readonly<RuntimeToolInput>,
  context: ToolAdmissionContext,
  kind: PathKind,
  action: "read" | "listed",
  split: PathSplit = wholePath,
  signal?: AbortSignal,
): Promise<PathInputRepair> {
  signal?.throwIfAborted();
  if (typeof input.path !== "string" && !Array.isArray(input.path)) return {};
  let paths: string[];
  let multiple = false;
  if (Array.isArray(input.path)) {
    if (!input.path.every((path): path is string => typeof path === "string")) return {};
    paths = input.path;
    multiple = true;
  } else {
    const raw = input.path;
    const parts = await existingPathList(raw, context, kind, split);
    multiple = parts !== undefined;
    paths = parts ? parts.map(({ written }) => written) : [raw];
  }
  const notices: string[] = [];
  if (multiple && typeof input.path === "string") notices.push(`[Path '${input.path}' names several paths; ${action} each in order.]`);
  let ambiguous = false;
  const moved: string[] = [];
  const prepared: string[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    const healed = await healMissingPathInput({ ...input, path }, context, kind, split);
    signal?.throwIfAborted();
    ambiguous ||= healed.ambiguous === true;
    const finalPath = healed.repair?.input.path;
    prepared.push(typeof finalPath === "string" ? finalPath : path);
    if (healed.movedTo !== undefined) moved.push(healed.movedTo);
    else if (healed.repair) notices.push(healed.repair.notice);
  }
  if (moved.length > 0) notices.push(movedDataNotice(context, moved));
  return {
    ...(ambiguous ? { ambiguous: true } : {}),
    reservedPaths: await Promise.all(prepared.map((path) => toolPathOf(context, split(path).path))),
    ...(notices.length > 0 ? { repair: { input: { ...input, path: multiple ? prepared : prepared[0] }, notice: notices.join("\n") } } : {}),
  };
}

/** Room for the framing of one read window (headers, notices, markers: a few hundred bytes) and a useful page. */
const MIN_MEMBER_BUDGET_BYTES = 1_024;
/** One notice for every path the call did not read, so its size does not grow with their count. */
function notReadNotice(paths: readonly string[]): string {
  const [first] = paths;
  if (first === undefined) return "";
  return paths.length === 1
    ? `[Not read: ${first}. This call reached its output limit. Read this path in a separate call.]`
    : `[${paths.length} paths not read, from ${first}: this call reached its output limit. Read them in a separate call.]`;
}

/** Upper bound of the UTF-8 text bytes a result adds once its text parts are joined. */
function textBytes(content: ToolResult["content"]): number {
  if (typeof content === "string") return Buffer.byteLength(content, "utf-8");
  return content.reduce((sum, part) => sum + (part.type === "text" ? Buffer.byteLength(part.text, "utf-8") + 1 : 0), 0);
}

/** Run batch members in order, retaining text headers and image parts.
 *
 *  With `budget`, members share the text bytes of the call in order: each member gets what remains after its
 *  header and the notice that would list the members after it. The first member whose share is too small to page
 *  ends the batch, and one notice lists it and every later member. Without it, every member runs with an unbounded
 *  share. */
export async function executePathBatch(paths: readonly string[], execute: (path: string, budget: number) => Promise<ToolResult>, budget = Number.POSITIVE_INFINITY): Promise<ToolResult> {
  const separatorBytes = (index: number) => index > 0 ? 2 : 0;
  const headerBytes = (index: number) => Buffer.byteLength(`### ${paths[index]}\n`, "utf-8") + separatorBytes(index);
  const noticeBytes = (index: number) => index < paths.length ? Buffer.byteLength(notReadNotice(paths.slice(index)), "utf-8") + separatorBytes(index) : 0;
  const results: ToolResult[] = [];
  let remaining = budget;
  for (const [index, path] of paths.entries()) {
    const share = remaining - headerBytes(index) - noticeBytes(index + 1);
    if (share < MIN_MEMBER_BUDGET_BYTES) break;
    const result = await execute(path, share);
    remaining -= headerBytes(index) + textBytes(result.content);
    results.push(result);
  }
  const notRead = notReadNotice(paths.slice(results.length));
  const outcome = results.some((result) => result.outcome === "error") ? "error"
    : results.some((result) => result.outcome === "interrupted") ? "interrupted" : "ok";
  // A single failure leaves its reason to the row. In a batch each member needs its own reason.
  let details: { displayContent: string } | undefined;
  if (outcome === "error" && results.some(result => resultDisplayText(result.details) !== undefined)) {
    const members = results.map((result, index) => {
      const text = typeof result.content === "string" ? result.content : result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const display = resultDisplayText(result.details);
      const reason = result.outcome === "error" && display !== undefined ? launderToolError(text) : undefined;
      return [`### ${paths[index]}`, reason, display ?? text].filter(Boolean).join("\n");
    });
    if (notRead) members.push(notRead);
    details = { displayContent: members.join("\n\n") };
  }
  if (results.every((result) => typeof result.content === "string")) {
    const members = results.map((result, index) => `### ${paths[index]}\n${result.content}`);
    return { content: [...members, ...(notRead ? [notRead] : [])].join("\n\n"), outcome, ...(details ? { details } : {}) };
  }
  return {
    content: [
      ...results.flatMap((result, index) => [
        { type: "text" as const, text: `### ${paths[index]}` },
        ...(typeof result.content === "string" ? [{ type: "text" as const, text: result.content }] : result.content),
      ]),
      ...(notRead ? [{ type: "text" as const, text: notRead }] : []),
    ],
    outcome,
    ...(details ? { details } : {}),
  };
}

/** What a path tool needs at a session path: an existing entry of a kind, or a place for a new file. */
type SessionPathTarget = PathKind | "new-file";

/** How the caller reads a path that is relative to the execution directory. */
type PathReading = (rawPath: string) => Effect.Effect<string>;
const waitingReading = (context: ToolAdmissionContext): PathReading => (rawPath) => Effect.promise(() => toolPathOf(context, rawPath));
const literalReading = (context: ToolAdmissionContext): PathReading => (rawPath) => Effect.succeed(resolve(context.executionCwd, rawPath));

/**
 * The session-directory path that a relative tool path names in Flywheel's
 * own vocabulary, or undefined. Flywheel names session files relative to the
 * session directory (`scratch/workflows/<slug>.workflow.yaml`), while a tool
 * resolves a relative path from the execution directory, so the model's read
 * of a path Flywheel showed it would miss.
 *
 * Only a path whose first segment is the scratch directory's name qualifies,
 * and the execution directory always wins: an existing entry there is never
 * redirected. A `new-file` target redirects only when the execution directory
 * has no entry with that first segment at all, so a project's own `scratch`
 * folder keeps every new file. Another target redirects only when the session
 * path exists with that kind.
 */
const sessionPathFor = Effect.fnUntraced(function* (probe: PathProbe, { executionCwd, scratchDir }: ToolAdmissionContext, rawPath: string, target: SessionPathTarget, reading: PathReading) {
  if (scratchDir === undefined || isAbsolute(rawPath) || rawPath.startsWith("~")) return undefined;
  const normalized = normalize(rawPath);
  const [first] = normalized.split(sep);
  if (first !== basename(scratchDir) || (yield* probe.exists(yield* reading(rawPath)))) return undefined;
  const sessionDir = dirname(scratchDir);
  const sessionPath = join(sessionDir, normalized);
  if (target === "new-file") return (yield* probe.exists(join(executionCwd, first))) || !fits(yield* probe.kind(sessionDir), "directory") ? undefined : sessionPath;
  return fits(yield* probe.kind(sessionPath), target) ? sessionPath : undefined;
});

/** What tells the agent, once for each call, that the project's data has
 *  another place now, and the new `paths` that the call uses. */
export function movedDataNotice({ stateDir }: Pick<ToolAdmissionContext, "stateDir">, paths: readonly string[] = []): string {
  const used = paths.map((path) => `'${path}'`).join(", ");
  const consequence = used === "" ? ", and this command names the old one" : `; using ${used}`;
  return `[The project's ${FLYWHEEL_DIR_NAME} folder is now '${stateDir}'${consequence}.]`;
}

type MovedPathContext = Pick<ToolAdmissionContext, "projectRoot" | "stateDir" | "userDataRoot">;

const movedPlace = ({ projectRoot, stateDir, userDataRoot }: MovedPathContext, path: string): MovedDataPath | undefined =>
  projectRoot === undefined || stateDir === undefined ? undefined : movedDataPath({ projectRoot, stateDir, userDataRoot }, path);

/** Where the data now is that the absolute `path` names in a former data folder of the project. Undefined for a path
 *  that exists or that names something else. Only a path in such a folder costs a file call. */
const movedPath = Effect.fnUntraced(function* (probe: PathProbe, context: MovedPathContext, path: string) {
  const moved = movedPlace(context, path);
  return moved === undefined || (yield* probe.exists(moved.unless)) ? undefined : moved.path;
});

/** `movedPath` with no file call on the calling thread. */
export const movedPathOf = (context: MovedPathContext, path: string): Promise<string | undefined> => Effect.runPromise(movedPath(waitingProbe, context, path));

/** `movedPath` for a path as the input spells it. A second reading of a spelling only ever names a path that exists,
 *  so a path that names no former data folder as it is written is not read at all. */
const movedInput = Effect.fnUntraced(function* (probe: PathProbe, context: ToolAdmissionContext, rawPath: string, reading: PathReading) {
  if (!rawPath.startsWith("~") && movedPlace(context, placed(context.executionCwd, rawPath)) === undefined) return undefined;
  return yield* movedPath(probe, context, yield* reading(rawPath));
});

/** `movedInput` with no file call on the calling thread. */
export const movedInputOf = (context: ToolAdmissionContext, rawPath: string): Promise<string | undefined> =>
  Effect.runPromise(movedInput(waitingProbe, context, rawPath, waitingReading(context)));

const placedPathRepair = Effect.fnUntraced(function* (probe: PathProbe, input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext, split: PathSplit, reading: PathReading) {
  const none: PathInputRepair = {};
  if (typeof input.path !== "string") return none;
  const { path: requested, suffix } = split(input.path);
  const swapped = (path: string, notice: string): PathInputRepair => ({ repair: { input: { ...input, path: `${path}${suffix}` }, notice } });
  const expanded = yield* homePath(probe, context.executionCwd, requested);
  const movedTo = yield* expanded === undefined ? movedInput(probe, context, requested, reading) : movedPath(probe, context, expanded);
  if (movedTo !== undefined) return { ...swapped(movedTo, movedDataNotice(context, [movedTo])), movedTo };
  return expanded === undefined ? none : swapped(expanded, `[Path '${requested}' was expanded to '${expanded}' in the user's home directory.]`);
});

const sessionPathRepair = Effect.fnUntraced(function* (probe: PathProbe, input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext, target: SessionPathTarget, split: PathSplit, reading: PathReading) {
  const placedInput = yield* placedPathRepair(probe, input, context, split, reading);
  if (placedInput.repair || typeof input.path !== "string") return placedInput;
  const { path: requested, suffix } = split(input.path);
  const sessionPath = yield* sessionPathFor(probe, context, requested, target, reading);
  return sessionPath === undefined ? placedInput : { repair: {
    input: { ...input, path: `${sessionPath}${suffix}` },
    notice: `[Path '${requested}' does not exist in the execution directory; using '${sessionPath}' in the session directory instead.]`,
  } } satisfies PathInputRepair;
});

/** The absolute path of a `path` input that names the home directory or the project's former data folder. It asks the
 *  file system on the calling thread, and only for such a path. */
export function placedPathInput(input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext): PathInputRepair {
  return Effect.runSync(placedPathRepair(blockingProbe, input, context, wholePath, (rawPath) => pathReading(blockingProbe, context.executionCwd, rawPath)));
}

/**
 * Admission preparation for a path tool: swaps a session-relative `path`
 * input (see `sessionPathFor`) for its absolute session-directory path,
 * keeping any selector suffix `split` separates. A path in the home
 * directory, and one in the project's former data folder (`movedPath`), gets
 * its absolute path here too. Every later resolution of the call, including
 * its reserved paths, then sees that one file.
 * `literal` is for a tool that takes its paths as they are written.
 */
export function prepareSessionPathInput(
  input: Readonly<RuntimeToolInput>,
  context: ToolAdmissionContext,
  target: SessionPathTarget,
  { split = wholePath, literal = false }: { readonly split?: PathSplit; readonly literal?: boolean } = {},
): Promise<PathInputRepair> {
  return Effect.runPromise(sessionPathRepair(waitingProbe, input, context, target, split, (literal ? literalReading : waitingReading)(context)));
}

/** Admission preparation for a tool that changes the one file that its `path` names: the session repair, and the
 *  file as the call's reservation. A name of only spaces is a file too, so the gate sees it. A call with no path, or
 *  an empty one, reserves nothing, so it runs alone. */
export async function prepareTargetPathInput(input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext, target: "file" | "new-file"): Promise<PathInputRepair> {
  const prepared = await prepareSessionPathInput(input, context, target);
  const { path } = prepared.repair?.input ?? input;
  return typeof path === "string" && path !== "" ? { ...prepared, reservedPaths: [await toolPathOf(context, path)] } : prepared;
}

/**
 * Admission preparation for a read-side tool whose `path` input must name an
 * existing path of `kind`. A session-relative path resolves first, through
 * `prepareSessionPathInput`. When it does not and `recoverMissingPath` heals it,
 * returns a repair that swaps in the healed cwd-relative path, keeping any
 * selector suffix `split` separates (read's `:5-16`). Returns no repair when
 * the path exists, is absent, or cannot be healed; the tool then reports the
 * miss itself.
 */
export async function healMissingPathInput(
  input: Readonly<RuntimeToolInput>,
  context: ToolAdmissionContext,
  kind: PathKind,
  split: PathSplit = wholePath,
): Promise<PathInputRepair> {
  const session = await prepareSessionPathInput(input, context, kind, { split });
  if (session.repair || typeof input.path !== "string") return session;
  const { path: requested, suffix } = split(input.path);
  if (requested.startsWith("~")) return {};
  const resolved = await toolPathOf(context, requested);
  if (await exists(resolved)) return {};
  // A worktree can lack a path that was shown relative to the owning project.
  // This exact-root recovery alone may leave executionCwd; discovery cannot.
  const projectCandidate = await projectPathCandidate(context, requested, kind);
  const recovery = await recoverMissingPath(context, resolved, kind, projectCandidate);
  if (recovery.kind === "missing") {
    if (projectCandidate && recovery.ambiguous) throw new Error(`Cannot resolve path '${requested}' to one existing path. Candidates: ${recovery.suggestions.join(", ")}; project-root candidate '${projectCandidate}'.`);
    return recovery.ambiguous ? { ambiguous: true } : {};
  }
  if (recovery.path === projectCandidate) return { repair: {
    input: { ...input, path: `${projectCandidate}${suffix}` },
    notice: `[Path '${requested}' does not exist in the execution directory; using '${projectCandidate}' under the project root instead.]`,
  } };
  const healed = inputPath(context.executionCwd, recovery.path);
  return {
    repair: {
      input: { ...input, path: `${healed}${suffix}` },
      notice: `[Path '${requested}' does not exist; showing '${healed}' instead.]`,
    },
  };
}

/**
 * The nearest existing directory above `resolvedPath`, a search root that does
 * not exist. Returns undefined when the path lies outside the execution
 * directory, or when the directory leads outside it or into a protected root:
 * those paths keep their not-found error.
 */
export async function existingParentInScope(scope: ToolAdmissionContext, resolvedPath: string): Promise<string | undefined> {
  const requested = relative(scope.executionCwd, resolvedPath);
  if (requested === "" || requested === ".." || requested.startsWith(`..${sep}`) || isAbsolute(requested)) return undefined;
  const parent = await nearestExistingDirectory(dirname(resolvedPath), scope.executionCwd);
  return await admissible(scope, parent) ? parent : undefined;
}

/**
 * The last admission repair for a search root (search, list) whose `path`
 * input does not exist, applied after healing found nothing: the tool runs on
 * the nearest existing parent inside the execution directory, and the notice
 * names that parent. Without the notice, an empty result would read as "not
 * in the requested path", which the call never proved.
 */
export async function widenToExistingParent(input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext, action: "searched" | "listed"): Promise<PathInputRepair> {
  if (typeof input.path !== "string" || input.path.startsWith("~")) return {};
  const resolved = await toolPathOf(context, input.path);
  if (await exists(resolved)) return {};
  const parent = await existingParentInScope(context, resolved);
  if (parent === undefined) return {};
  const widened = inputPath(context.executionCwd, parent);
  return {
    repair: {
      input: { ...input, path: widened },
      notice: `[Path '${input.path}' does not exist; ${action} its nearest existing parent '${widened}' instead.]`,
    },
  };
}
