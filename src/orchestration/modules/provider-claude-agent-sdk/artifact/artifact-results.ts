import { Option, Schema } from "effect";
import { shownThreads, type ShownThread } from "./artifact-comment-text.js";

// The engine's structured tool results are an external boundary (engine 2.1.332). Each decoder keeps the fields that
// Flywheel reads and ignores every other field, so a field that a later engine adds changes nothing here. The engine
// strips the content of a comments read from its structured result, so the words come from the read's text
// (`shownThreads`).

/** One reply that the artifact tool posts into a comment thread, and whether it resolves the thread after it. */
export interface ArtifactReply {
  readonly threadId: string;
  readonly text: string;
  readonly resolve: boolean;
}

/** One call that an artifact engine made and the run's gate admitted: the tool's name, its input, its structured
 *  result, which is the engine's `tool_use_result`: an object on success, and a text that starts with "Error:" on a
 *  refusal, and the text of its tool result, which the engine's model reads. */
export interface ArtifactToolCall {
  readonly name: string;
  readonly input: { readonly [field: string]: unknown };
  // oxlint-disable-next-line anti-slop/no-unknown-fields -- boundary: the engine's structured tool result, which this file decodes
  readonly result: unknown;
  readonly text: string;
}

/** The longest refusal text that a result carries. A refusal can quote a whole page after its first line. */
const MAX_REFUSAL_CHARS = 600;

/** An artifact tool call that the engine refused, with the first line of its reason. `notFound` is set when the
 *  artifact does not exist for the login: it was deleted, or another account owns it. */
export class ArtifactRefusal extends Error {
  constructor(message: string, readonly notFound: boolean) {
    super(message);
    this.name = "ArtifactRefusal";
  }
}

/** A login that served no call of an action and that Flywheel holds back, such as an account that reached its usage
 *  limit or that extra usage served while paid use is off (PI-MODEL-078). The action moves on to the next login. */
export class ArtifactLoginHeld extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArtifactLoginHeld";
  }
}

/** The refusal of one call: the engine answers a refused call with a text that starts with "Error:". */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the engine's structured tool result
function refusalOf(result: unknown): ArtifactRefusal | undefined {
  if (typeof result !== "string") return undefined;
  const reason = (result.split("\n", 1)[0] ?? "").replace(/^Error:\s*/u, "").trim().slice(0, MAX_REFUSAL_CHARS);
  // A version list of an artifact that the login does not own says so instead of "not found".
  return new ArtifactRefusal(reason.length > 0 ? reason : "The engine refused the call.", /\bnot found\b|\bdoes not own an artifact\b/iu.test(reason));
}

const PublishResultSchema = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  updated: Schema.Boolean,
  version: Schema.optionalKey(Schema.String),
});

/** What a publish produced: the artifact's url and title, the published version, and whether it was a new version of
 *  an artifact that already existed. */
export type PublishedArtifact = typeof PublishResultSchema.Type;

/** The artifact that the publish call of `calls` produced. Throws the call's `ArtifactRefusal`, or an Error when the
 *  engine made no publish call or its result has no url. */
export function publishedArtifact(calls: readonly ArtifactToolCall[]): PublishedArtifact {
  const call = calls.find((entry) => entry.name === "Artifact" && entry.input["action"] === "publish");
  if (call === undefined) throw new Error("The artifact engine made no publish call.");
  const refusal = refusalOf(call.result);
  if (refusal !== undefined) throw refusal;
  return Option.getOrThrowWith(Schema.decodeUnknownOption(PublishResultSchema)(call.result), () => new Error("The publish result named no artifact."));
}

const VersionListSchema = Schema.Struct({
  page_versions: Schema.Struct({ rows: Schema.Array(Schema.Struct({ id: Schema.String, current: Schema.optionalKey(Schema.Boolean) })) }),
});

/** A version id as the engine accepts one. The id becomes part of a file name, so nothing else passes. */
const VERSION_ID = /^[\w-]{1,64}$/u;

/** The id of the live version in the structured result of a version list, or undefined when the result is a refusal
 *  or names no live version. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the engine's structured tool result
export function listedLiveVersion(result: unknown): string | undefined {
  const live = Option.getOrUndefined(Schema.decodeUnknownOption(VersionListSchema)(result))?.page_versions.rows.find((row) => row.current === true)?.id;
  return live !== undefined && VERSION_ID.test(live) ? live : undefined;
}

/** The live version of the artifact, from the version list call of `calls`. Throws the call's `ArtifactRefusal`, or an
 *  Error when the engine made no list call or its result names no live version. */
export function liveVersion(calls: readonly ArtifactToolCall[]): string {
  const call = calls.find((entry) => entry.name === "Artifact" && entry.input["action"] === "list");
  if (call === undefined) throw new Error("The artifact engine listed no versions.");
  const refusal = refusalOf(call.result);
  if (refusal !== undefined) throw refusal;
  const live = listedLiveVersion(call.result);
  if (live === undefined) throw new Error("The version list named no live version.");
  return live;
}

const VersionReadSchema = Schema.Struct({ read: Schema.Struct({ bytes: Schema.Number }) });

/** The first line of a version read's text, which names the version and the file where the engine saved its page. */
const SAVED_PAGE = /^\[Artifact [^\s,]+, version ([\w-]+) saved to (.+?)\. It may include /u;

/** Where the engine saved the page that the version read of `calls` fetched, and its size in bytes. The structured
 *  result holds no page; the text of the tool result names the file on its first line, and the size comes from the
 *  structured result, so the caller can check the file against it. Throws the read's `ArtifactRefusal`, or an Error
 *  when the engine made no read, or when its text names no saved file of the version that the read asked for. */
export function savedPage(calls: readonly ArtifactToolCall[]) {
  const call = calls.find((entry) => entry.name === "Artifact" && entry.input["action"] === "read");
  if (call === undefined) throw new Error("The artifact engine read no version.");
  const refusal = refusalOf(call.result);
  if (refusal !== undefined) throw refusal;
  const read = Option.getOrThrowWith(Schema.decodeUnknownOption(VersionReadSchema)(call.result), () => new Error("The version read result was unreadable."));
  const saved = SAVED_PAGE.exec(call.text.split("\n", 1)[0] ?? "");
  if (saved?.[1] !== call.input["version"] || saved?.[2] === undefined) throw new Error("The version read named no saved page of that version.");
  return { path: saved[2], bytes: read.read.bytes };
}

const CommentSchema = Schema.Struct({
  id: Schema.String,
  role: Schema.optionalKey(Schema.String),
  created_at: Schema.optionalKey(Schema.String),
  sent_to_claude: Schema.optionalKey(Schema.Boolean),
  sent_by_viewer: Schema.optionalKey(Schema.Boolean),
  awaiting_reply: Schema.optionalKey(Schema.Boolean),
});

const ThreadSchema = Schema.Struct({
  id: Schema.String,
  resolved: Schema.Boolean,
  claude_activated: Schema.Boolean,
  carried: Schema.optionalKey(Schema.Boolean),
  comments: Schema.Array(CommentSchema),
});

const ReadResultSchema = Schema.Struct({
  threads: Schema.Array(ThreadSchema),
  threads_dropped: Schema.optionalKey(Schema.Boolean),
});

const decodeRead = Schema.decodeUnknownOption(ReadResultSchema);

/** One comment of a thread. `author` and `text` come from the read's text, and a thread that Flywheel could not read
 *  there has neither. */
interface ArtifactComment {
  readonly id: string;
  /** The engine's label for the author, such as "the user (owner)", "editor 1a2b3c4d", or "Claude (via the user)". */
  readonly author?: string;
  /** "assistant" on a reply that Claude posted; a person's comment has none. */
  readonly role?: string;
  readonly text?: string;
  readonly createdAt?: string;
  /** A person sent the comment to Claude, which asks for a reply. */
  readonly sentToClaude: boolean;
  readonly awaitingReply: boolean;
}

/** One comment thread of an artifact. `activated` is set when a person sent the thread to Claude: only such a thread
 *  takes a reply. `anchor` holds the marker rows that place the thread on the page, such as its location. `unread` is
 *  set when Flywheel could not read the thread's text, so its comments have no author or text. */
export interface ArtifactThread {
  readonly id: string;
  readonly resolved: boolean;
  readonly activated: boolean;
  readonly anchor?: string;
  readonly unread?: true;
  readonly comments: readonly ArtifactComment[];
}

/** What one read of an artifact's comments returned, in the order of its structured result. `allThreads` is false
 *  when the engine could not read some threads that claude.ai holds (its `threads_dropped` flag), so threads may be
 *  missing from `threads`. */
export interface CommentRead {
  readonly threads: readonly ArtifactThread[];
  readonly allThreads: boolean;
}

/**
 * The comment threads of the read call in `calls` that names no thread. The structured result gives each thread's
 * ids, state, and order; the text of the call gives the authors, the words, and the anchors (`shownThreads`). A thread
 * that the text does not show in full takes them from the read of that one thread in `calls` (a read call with its
 * `thread_id`), with that call's structured record, and is `unread` when no such read shows it. Throws the read's
 * `ArtifactRefusal`, or an Error when the engine made no read call or its structured result is unreadable.
 */
export function commentRead(calls: readonly ArtifactToolCall[]): CommentRead {
  const reads = calls.filter((entry) => entry.name === "ArtifactComments" && entry.input["action"] === "read");
  const read = reads.find((entry) => entry.input["thread_id"] === undefined);
  if (read === undefined) throw new Error("The artifact engine read no comments.");
  const refusal = refusalOf(read.result);
  if (refusal !== undefined) throw refusal;
  const page = Option.getOrThrowWith(decodeRead(read.result), () => new Error("The comments result was unreadable."));
  const shown = shownThreads(read.text, page.threads);
  const threads = page.threads.map((thread) => {
    const own = shown.get(thread.id);
    if (own !== undefined) return artifactThread(thread, own);
    return threadRead(reads.find((entry) => entry.input["thread_id"] === thread.id), thread.id) ?? artifactThread(thread, undefined);
  });
  return { threads, allThreads: page.threads_dropped !== true };
}

/** The thread `id` as the read of that one thread shows it, or undefined when that read did not run, was refused, or
 *  does not show the thread in full. */
function threadRead(call: ArtifactToolCall | undefined, id: string): ArtifactThread | undefined {
  if (call === undefined) return undefined;
  const page = Option.getOrUndefined(decodeRead(call.result));
  const record = page?.threads.find((thread) => thread.id === id);
  const shown = page === undefined ? undefined : shownThreads(call.text, page.threads).get(id);
  return record === undefined || shown === undefined ? undefined : artifactThread(record, shown);
}

function artifactThread(record: typeof ThreadSchema.Type, shown: ShownThread | undefined): ArtifactThread {
  return {
    id: record.id,
    resolved: record.resolved,
    activated: record.claude_activated,
    ...(shown?.anchor === undefined ? {} : { anchor: shown.anchor }),
    ...(shown === undefined ? { unread: true } : {}),
    comments: record.comments.map((comment, index) => {
      const words = shown?.comments[index];
      return {
        id: comment.id,
        ...(words === undefined ? {} : { author: words.author }),
        ...(comment.role === undefined ? {} : { role: comment.role }),
        ...(words === undefined ? {} : { text: words.text }),
        ...(comment.created_at === undefined ? {} : { createdAt: comment.created_at }),
        sentToClaude: comment.sent_to_claude === true,
        awaitingReply: comment.awaiting_reply === true,
      };
    }),
  };
}

/** The refusal of a run whose every call claude.ai refused because the artifact or the thread does not exist for the
 *  login, or undefined when the run made no call or one call got past that. Only such a run says that another login
 *  can own the artifact. */
export function notFoundRun(calls: readonly ArtifactToolCall[]): ArtifactRefusal | undefined {
  const refusals = calls.map((call) => refusalOf(call.result));
  const first = refusals[0];
  return first !== undefined && refusals.every((refusal) => refusal?.notFound === true) ? first : undefined;
}

const ReplyResultSchema = Schema.Struct({
  replied: Schema.Boolean,
  not_activated: Schema.optionalKey(Schema.Boolean),
  already_answered: Schema.optionalKey(Schema.Boolean),
  summon_answered: Schema.optionalKey(Schema.Boolean),
  summon_foreign: Schema.optionalKey(Schema.Boolean),
  page_owns_threads: Schema.optionalKey(Schema.Boolean),
});

const ResolveResultSchema = Schema.Struct({
  thread_resolved: Schema.Boolean,
  not_activated: Schema.optionalKey(Schema.Boolean),
  not_authorized: Schema.optionalKey(Schema.Boolean),
  summon_foreign: Schema.optionalKey(Schema.Boolean),
  relayed_credential: Schema.optionalKey(Schema.Boolean),
  page_owns_threads: Schema.optionalKey(Schema.Boolean),
});

/** Why the engine declined a reply or a resolve, from the flags of its result, as a person reads it. */
const DECLINE_REASONS: readonly (readonly [flag: string, reason: string])[] = [
  ["not_activated", "no viewer sent this thread to Claude"],
  ["already_answered", "a reply from this Claude account already answers every request on the thread, so this reply would repeat it"],
  ["summon_answered", "another reply already answered the request that was sent to Claude on this thread"],
  ["summon_foreign", "another session answers this thread"],
  ["not_authorized", "this account may not resolve the thread"],
  ["relayed_credential", "this sign-in may not resolve the thread"],
  ["page_owns_threads", "the page answers its own threads"],
];

/** What one reply did: whether it was posted and whether its thread was resolved, or why not. A step that the
 *  engine never reached has no outcome and states that. `failed` is set when a step failed: the engine refused it,
 *  did not make it, or gave a result that Flywheel cannot read, or declined it for no reason that Flywheel knows. A
 *  step that claude.ai declined for a stated reason, such as a request that Claude already answered, did not fail. */
export interface ReplyOutcome {
  readonly threadId: string;
  readonly replied: boolean;
  readonly resolved?: boolean;
  readonly reason?: string;
  readonly failed?: true;
}

/** The outcome of each of `replies`, in order, from the engine's reply and resolve calls in `calls`. */
export function replyOutcomes(replies: readonly ArtifactReply[], calls: readonly ArtifactToolCall[]): readonly ReplyOutcome[] {
  const callOf = (action: string, threadId: string) => calls.find((entry) => entry.name === "ArtifactComments" && entry.input["action"] === action && entry.input["thread_id"] === threadId);
  return replies.map((reply) => {
    const replied = step(callOf("reply", reply.threadId), decodeReply, "replied");
    const resolved = reply.resolve ? step(callOf("resolve", reply.threadId), decodeResolve, "thread_resolved") : undefined;
    const reasons = [replied.reason, resolved?.reason].filter((reason) => reason !== undefined);
    return {
      threadId: reply.threadId,
      replied: replied.done,
      ...(resolved === undefined ? {} : { resolved: resolved.done }),
      ...(reasons.length === 0 ? {} : { reason: [...new Set(reasons)].join("; ") }),
      ...(replied.failed || resolved?.failed ? { failed: true } as const : {}),
    };
  });
}

/** The flags of a reply or resolve result. */
interface StepFlags { readonly [flag: string]: boolean | undefined }

const decodeReply = Schema.decodeUnknownOption(ReplyResultSchema);
const decodeResolve = Schema.decodeUnknownOption(ResolveResultSchema);

/** Whether one reply or resolve step succeeded, and why not when it did not: a known decline, or a failure. */
interface StepOutcome {
  readonly done: boolean;
  readonly reason?: string;
  readonly failed?: true;
}

/** The outcome of the step that `call` made, by its result's `doneFlag`. */
function step(call: ArtifactToolCall | undefined, decode: (value: unknown) => Option.Option<StepFlags>, doneFlag: string): StepOutcome {
  if (call === undefined) return { done: false, reason: "the engine did not make this call", failed: true };
  const refusal = refusalOf(call.result);
  if (refusal !== undefined) return { done: false, reason: refusal.message, failed: true };
  const decoded = decode(call.result);
  if (Option.isNone(decoded)) return { done: false, reason: "the engine's result was unreadable", failed: true };
  if (decoded.value[doneFlag] === true) return { done: true };
  const declined = DECLINE_REASONS.find(([flag]) => decoded.value[flag] === true)?.[1];
  return declined === undefined ? { done: false, reason: "the engine declined the call", failed: true } : { done: false, reason: declined };
}
