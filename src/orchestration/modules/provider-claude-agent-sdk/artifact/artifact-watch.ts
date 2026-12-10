import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { abortableSleep } from "../../../../infra/timing/abort.js";
import type { ArtifactThread } from "./artifact-results.js";

/** How often a watch reads the comments, how long it runs, and how many polls in a row may fail before it ends. */
export const WATCH_POLL_MS = 120_000;
export const WATCH_DEADLINE_MS = 2 * 60 * 60 * 1000;
const WATCH_MAX_FAILED_POLLS = 3;

/** What one poll found that the chat has not heard of: comments by viewers, and how many threads hold them. */
export interface CommentNews {
  readonly comments: number;
  readonly threads: number;
}

/** Why a watch ended: its owner stopped it (`stopped`), its session closed (`closed`), it reached its deadline, or
 *  `WATCH_MAX_FAILED_POLLS` polls in a row failed. */
type WatchEnd = "stopped" | "closed" | "deadline" | "failures";

/** How a watch ended, and what it did. A watch that failed polls ended with the last poll's error message. */
export interface WatchOutcome {
  readonly end: WatchEnd;
  readonly polls: number;
  readonly wakes: number;
  readonly failure?: string;
}

/** The time source of a watch. */
export interface WatchClock {
  now(): number;
  /** Waits `ms`, and rejects with the abort's reason when `signal` aborts first. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

const SYSTEM_CLOCK: WatchClock = { now: () => Date.now(), sleep: abortableSleep };

/** The ids of the comments that people wrote. A reply that Claude posted has a role ("assistant"), so it wakes no chat. */
function viewerComments(threads: readonly ArtifactThread[]): readonly { readonly threadId: string; readonly commentId: string }[] {
  return threads.flatMap((thread) => thread.comments.filter((comment) => !comment.role).map((comment) => ({ threadId: thread.id, commentId: comment.id })));
}

/**
 * Watches the comments of one artifact until the watch ends. The first poll sets what the chat already knows; each
 * later poll that finds a viewer comment the chat has not heard of calls `deliver` with the news and the poll's
 * number. A comment counts as heard once `deliver` accepts it; while `deliver` declines, such as while the chat
 * waits on the person's answer, the comment stays new and the next poll offers it again with any later ones.
 *
 * The watch polls every `WATCH_POLL_MS`, so polls never overlap. It ends when `signal` aborts, with the abort's
 * reason as its end (`stopped` or `closed`), at `WATCH_DEADLINE_MS` after its start, or after
 * `WATCH_MAX_FAILED_POLLS` failed polls in a row. A poll in flight at its end is aborted, and what it finds after the
 * end wakes nothing. It never rejects.
 */
export async function watchComments(input: {
  readonly poll: (signal: AbortSignal) => Promise<readonly ArtifactThread[]>;
  readonly deliver: (news: CommentNews, poll: number) => boolean;
  readonly signal: AbortSignal;
  readonly clock?: WatchClock;
}): Promise<WatchOutcome> {
  const { poll, deliver, signal } = input;
  const clock = input.clock ?? SYSTEM_CLOCK;
  const endsAt = clock.now() + WATCH_DEADLINE_MS;
  const ended = (): WatchEnd => signal.reason === "closed" ? "closed" : "stopped";
  // The deadline also aborts a poll in flight, on the watch's own clock.
  const finished = new AbortController();
  const deadline = new AbortController();
  void clock.sleep(WATCH_DEADLINE_MS, AbortSignal.any([signal, finished.signal])).then(() => { deadline.abort("deadline"); }, () => {});
  const pollSignal = AbortSignal.any([signal, deadline.signal]);
  try {
    return await watchUntilEnd();
  } finally {
    finished.abort();
  }

  async function watchUntilEnd(): Promise<WatchOutcome> {
    let heard: Set<string> | undefined;
    let polls = 0;
    let wakes = 0;
    let failed = 0;
    while (!signal.aborted) {
      if (polls > 0) {
        const wait = Math.min(WATCH_POLL_MS, endsAt - clock.now());
        if (wait <= 0) return { end: "deadline", polls, wakes };
        try {
          await clock.sleep(wait, signal);
        } catch {
          break;
        }
        if (clock.now() >= endsAt) return { end: "deadline", polls, wakes };
      }
      polls += 1;
      let threads: readonly ArtifactThread[];
      try {
        threads = await poll(pollSignal);
      } catch (error) {
        if (signal.aborted) break;
        if (clock.now() >= endsAt) return { end: "deadline", polls, wakes };
        failed += 1;
        if (failed >= WATCH_MAX_FAILED_POLLS) return { end: "failures", polls, wakes, failure: errorMessage(error) };
        continue;
      }
      if (signal.aborted) break;
      if (clock.now() >= endsAt) return { end: "deadline", polls, wakes };
      failed = 0;
      const comments = viewerComments(threads);
      if (heard === undefined) {
        heard = new Set(comments.map(({ commentId }) => commentId));
        continue;
      }
      const known = heard;
      const fresh = comments.filter(({ commentId }) => !known.has(commentId));
      if (fresh.length === 0) continue;
      if (deliver({ comments: fresh.length, threads: new Set(fresh.map(({ threadId }) => threadId)).size }, polls)) {
        wakes += 1;
        for (const { commentId } of fresh) known.add(commentId);
      }
    }
    return { end: ended(), polls, wakes };
  }
}
