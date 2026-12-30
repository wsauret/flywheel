/**
 * The records that background work and its helpers share: a task's result,
 * its metadata, and who stopped or interrupted it. The registry, its process
 * table, its notifications, and its producers all read these shapes, so they
 * sit below every one of them.
 */

import type { InFlightWrite } from "../../../../infra/substrate/store/event-store-types.js";
import type { MutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js";
import type { UnlandedWork } from "../../../../infra/substrate/file-mutations/unlanded-work.js";
import type { PausedBy } from "../../../../infra/substrate/events/output-blocks.js";
import type { BackgroundCommandRecord } from "../../../../infra/substrate/runtime-facts/runtime-fact-types.js";

/** The result of background work, by status. */
export type BackgroundWorkResult =
  | BackgroundWorkResultBase & {
    /** `partial`: the work stopped at its turn budget and `content` is what it
     *  had, not a completion. The parent decides whether to retask or accept. */
    /** `stopped`: a person ended the work with Cancel; `cancelled`: the
     *  requesting agent did. Both end the run for its parent; only an
     *  explicit Resume of a child runs it again. */
    status: "completed" | "partial" | "cancelled" | "stopped";
  }
  | BackgroundWorkResultBase & {
    status: "failed";
    /** Internal retry admission evidence. Present only for a model-run failure. */
    modelFailure?: true;
  }
  | BackgroundWorkResultBase & {
    /** `interrupted`: a person, the parent agent, or the runtime interrupted a child run. The run
     *  has not ended: it keeps its parent binding and can resume (ARCH-SESSIONS-018). */
    status: "interrupted";
    /** Who interrupted the child run: a person, its parent agent, or the
     *  runtime. Absent for a planned replacement's cut, which the successor
     *  resumes without a notice. */
    interruptedBy?: PausedBy;
  };

interface BackgroundWorkResultBase {
  content: string;
  /** A wait's notice that a route may deliver with the parked tool results it follows (`ConversationMessage`
   *  `runtimeNotice`): only a reply wait's end without a reply sets it. */
  runtimeNotice?: true;
  executionOutputTail?: string;
  /** A background command has one exactly when its exit was observed. One
   *  without it ended with no recorded outcome, as in a crash. */
  exit?: CommandExit;
  /** What a mutating command published to the project when it exited. The
   *  registry records it with the settled tail, against the original tool
   *  call, so that call's row and per-file undo find it. */
  mutationEvidence?: MutationEvidence;
  /** The file changes of a child run that did not land. The run failed for them, unless a Cancel had ended it. */
  unlanded?: UnlandedWork;
  usage?: {
    totalTokens: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
    reasoningTokens?: number;
    totalCostUsd?: number;
    toolUses: number;
    durationMs: number;
  };
}

/** The result of work that ended. An interrupted run has not ended, so it
 *  never records a completion. */
export type EndedWorkResult = Exclude<BackgroundWorkResult, { readonly status: "interrupted" }>;

/** Identity pair of the originating tool call. Deferred facts written after
 *  dispatch (live output tails, terminal results, background meta) echo the
 *  identity the call's tool.input.completed fact carries so the
 *  tool-execution projection can match them to that call. */
export interface ToolCallIdentity {
  parentToolUseId?: string;
  modelRequestId?: string;
}

/** The identity of the call that work came from, without the work's other metadata. */
export function identityOf(meta: ToolCallIdentity): ToolCallIdentity {
  return {
    ...(meta.parentToolUseId ? { parentToolUseId: meta.parentToolUseId } : {}),
    ...(meta.modelRequestId ? { modelRequestId: meta.modelRequestId } : {}),
  };
}

interface BackgroundWorkMetaBase extends ToolCallIdentity {
  id: string;
  type: string;
  description: string;
  /** What the work is for, in words that an agent or a workflow's author
   *  wrote, and absent when nobody wrote any. A session list names awaited
   *  work by it. For a shell command it is the call's summary (PI-AGENT-158),
   *  which also names the command in the background list, a watch's rows, and
   *  the check of a running command; other model-facing text keeps
   *  `description`. */
  summary?: string;
  toolUseId?: string;
  /** The key the completion publishes under, so a repeat of it commits once. */
  notificationKey?: string;
  /** Set for a watch (ARCH-TOOLS-059): its result content is its last notice
   *  already formatted, an empty one sends no notice, and its index record
   *  marks it. */
  watch?: true;
  /** Set for work that ran in a tool call of this host and left it, such as a script. The registry records it as a
   *  command, a stop of it is a request until it settles, its end is owed to its agent also when the host closes
   *  (PI-AGENT-033), and one write records that end and holds its notice (`NoticedEnd`). */
  leftItsCall?: true;
}

export type BackgroundWorkMeta = BackgroundWorkMetaBase & (
  | { model: string; effort?: string; roleSessionId?: string }
  | { model?: never; effort?: never; roleSessionId?: never }
);

/** The `summary` of a child run: the first of `names` that says more than
 *  `kind`, the name of its agent type or `workflow`. A launch without a
 *  description records its agent type as one, so a resumed or restored run
 *  tells a written description by the same comparison. */
export function childRunSummary(kind: string, ...names: readonly (string | null)[]): { readonly summary?: string } {
  const summary = names.find((name) => name && name.toLowerCase() !== kind.toLowerCase());
  return summary ? { summary } : {};
}

/** How a command whose end was observed ended: with its own exit code, or
 *  by a signal, which leaves it no exit code. `signal` is null when the
 *  platform named none. */
export type CommandExit = { readonly code: number } | { readonly signal: string | null };

/** The end of the work that a notice reports. The sink records it in the write that holds the notice, so a crash leaves
 *  both or neither, and then calls `recorded`, again for each retry. */
export interface NoticedEnd {
  readonly record: BackgroundCommandRecord;
  /** The in-flight state that the end makes void, which the same write retires. */
  readonly retires?: readonly InFlightWrite[];
  readonly recorded: () => void;
}

/** What asked a task to stop: its requesting agent, a person, the runtime,
 *  or `pause`, the interrupt of the agent that started it. A pause ends a
 *  command, and a subagent keeps its run for its parent's Resume. */
export type BackgroundKillSource = "agent" | "user" | "runtime" | "pause";

/** Who interrupted a tracked child now, as the child's own runner reports
 *  it, or nothing while it is not interrupted. A child that its parent agent
 *  or the runtime interrupted is not active work: no wait parks on it, and a
 *  handoff does not wait for it. A child that a person interrupted stays the
 *  parent's active work (PI-AGENT-025). A Resume makes it active work again. */
export interface ChildInterruption {
  interruptedBy(): PausedBy | undefined;
  /** Calls `listener` on each change of `interruptedBy`, until the returned
   *  function ends the observation. */
  observe(listener: () => void): () => void;
}
