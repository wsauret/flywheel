/**
 * Explicit owner of one host's background execution.
 *
 * Background work can outlive the turn that started it. Host-owned work, such
 * as a subagent or background command, closes with the runner. A workflow has
 * its own durable session, so the host tracks its result but detaches that
 * observer on close. The owner carries the Effect scope, blanket kill signal,
 * and registry that enforce these distinct lifetimes.
 *
 * `close()` is the host's settlement gate. It runs one fixed order and is
 * idempotent, so a host that closes on both its failure and its success path
 * closes once and every caller awaits the same settlement:
 *
 *  1. stop admission, so nothing new is admitted or registered from here on;
 *  2. fire the kill signal and close the owned scope, which interrupts every
 *     admitted dispatch fiber and awaits its real settlement - including a
 *     dispatch still queued behind the concurrency admission gate (ARCH-TOOLS-004), which is why
 *     the registry is only touched afterwards;
 *  3. when the host closes for a planned replacement, save every running
 *     script before step 1 and hand every running managed command to the
 *     next build, so the next step ends none of them.
 *     Every other close, such as a person deleting a chat or a child that
 *     settles, ends its commands;
 *  4. terminate every tracked task and await it, so each one's notification is
 *     delivered or suppressed before close resolves; and
 *  5. drain each registered settle, in registration order.
 *
 * A host built with a command handover adopts the commands a previous build
 * handed to its conversation through `adoptHandedOver()`, before its first
 * model request, so a re-entered host parks on an adopted command as on one it
 * launched, taking each row's command from its executor's keeper when the
 * keeper holds it. A row that pass leaves, such as one whose supervisor did
 * not answer in time, is tried again in the background, at a growing
 * interval, until none is left or the host closes. The executor's keeper is
 * one such owner per conversation no host holds, which gives each command it
 * holds up to that conversation's host through `release()`.
 *
 * A host closes its owner before it disposes anything the background work can
 * still reach: durable writers, conversation trees and projections, render
 * callbacks, injection queues.
 */

import { Effect, Exit, Fiber, Scope } from "effect";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { Log } from "../../../infra/diagnostics/log.js";
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js";
import type { OwnedProcess } from "../../../infra/supervision/launch/owned-subprocess.js";
import type { BackgroundWorkRegistry } from "../../session/control/background-work/background-work.js";
import type { CommandHandoverHost, CommandWaiters } from "./command-handover.js";
import { createSavedWorkOwner, type SavedWorkDispatch } from "./saved-work.js";
import { createShellRuntime } from "./shell-runtime.js";
import type { ShellRuntimeClient } from "../tools/bash/execution/shell-runtime-types.js";

const log = Log.create({ service: "background-execution-owner" });

/** The wait before a row an adoption left is tried again, which doubles up
 *  to the longest. A row stays left while its supervisor cannot answer, or
 *  speaks another version, so the longest wait bounds how late this host
 *  learns that such a command ended. */
const ADOPTION_RETRY_FIRST_MS = 1_000;
const ADOPTION_RETRY_LONGEST_MS = 30_000;

export interface BackgroundExecutionOwner<R extends BackgroundWorkRegistry = BackgroundWorkRegistry> {
  /** Fires once, at the start of `close()`. Background dispatches ride it so
   *  work still being constructed when the host closes is stopped too. */
  readonly signal: AbortSignal;
  readonly tasks: R;
  /** Host-generation shell execution surface. */
  readonly shell: ShellRuntimeClient;
  /** Admits one background dispatch and forks it into this owner's scope, so the
   *  owner's close interrupts it and awaits its exit: a `close()` that lands
   *  while the dispatch is still queued behind the admission gate waits for it
   *  instead of racing it. `work` receives this owner's kill signal, and it must
   *  own whatever external Promise it starts, which is what
   *  `bridgeExternalPromise` is for: the fiber's exit is all this owner can
   *  await. Null once closed, so refused work never starts and never falls into
   *  a detached lifetime. */
  run<A, E = never>(work: (signal: AbortSignal) => Effect.Effect<A, E>): Fiber.Fiber<A, E> | null;
  /** Registers owned work `close()` must drain after the registry. Throws once
   *  closed: nothing registered then would ever be drained. */
  addSettle(settle: () => Promise<void>): void;
  /** Adopts the scripts that a previous build saved for this host's
   *  conversation and then the commands it handed over,
   *  once, and tries each row it left again until the host closes. Resolves
   *  after the first pass, at once for a host built without a command
   *  handover, and never rejects. */
  adoptHandedOver(): Promise<void>;
  /** Continues the scripts that a previous build saved, with what the loop of
   *  the conversation lends. It returns at once: nothing waits for them. */
  continueSavedWork(dispatch: SavedWorkDispatch): void;
  /** Settles once a loop lent the adopted scripts its tools, or once they ended. Nothing when none waits for a loop. */
  savedWorkLent(): Promise<void> | undefined;
  /** Ends each adopted script that still waits for a loop, with its report, because no loop could start. */
  abandonSavedWork(reason: string): Promise<void>;
  /** Tells the agent, once, of each background script and command that a crash
   *  ended, after the first adoption pass, which finds the work that still runs.
   *  Resolves once each report is owed work of `tasks`, at once for a host
   *  built without its session's records, and never rejects. */
  reportLostScripts(): Promise<void>;
  /** Gives the running command `processId` to another host in this process,
   *  once an adoption pass under way has finished, and answers its
   *  container. Nothing when this owner holds no such command or has begun
   *  to close. */
  release(processId: string): Promise<OwnedProcess | undefined>;
  close(): Promise<void>;
}

/** The stored records of the session that a host runs. */
export interface SessionRecords {
  readonly reader: AsyncEventStateReadSurface;
  readonly sessionId: string;
}

export function createBackgroundExecutionOwner<R extends BackgroundWorkRegistry>(
  tasks: R,
  handover?: CommandHandoverHost,
  options: {
    /** A chat's own turns run this host's commands (agent purpose
     *  `interactive-chat`), so processor admission never holds them. */
    readonly processorExempt?: boolean;
    /** The first wait before a left row is tried again; a test shortens it. */
    readonly adoptionRetryFirstMs?: number;
    /** Where the host finds the work that a crash ended. The keeper of an
     *  executor runs no agent and has none. */
    readonly records?: SessionRecords;
  } = {},
): BackgroundExecutionOwner<R> {
  const adoptionRetryFirstMs = options.adoptionRetryFirstMs ?? ADOPTION_RETRY_FIRST_MS;
  const abort = new AbortController();
  const shellRuntime = createShellRuntime(tasks, { signal: abort.signal, processorExempt: options.processorExempt === true });
  const dispatches = Scope.makeUnsafe("parallel");
  const savedWork = handover?.holder === "conversation" ? createSavedWorkOwner(tasks, handover) : undefined;
  const waiterOf: CommandWaiters = handover?.holder === "keeper" ? handover.waiterOf : (commandId) => savedWork?.waiterOf(commandId);
  const settles: Array<() => Promise<void>> = [tasks.closeNotifications];
  let closing: Promise<void> | null = null;
  let workAdoption: Promise<void> | undefined;
  let firstAdoption: Promise<void> | undefined;
  let adoption: Promise<number> | undefined;
  let lostReport: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  /** One adoption pass, which answers how many rows it left. */
  const adopt = (host: CommandHandoverHost, quiet: boolean): Promise<number> => {
    adoption = shellRuntime.adopt(host, waiterOf, quiet).catch((err: unknown) => {
      log.warn("handed-over commands could not be read; they are left for a later host", { sessionId: host.sessionId, error: errorMessage(err) });
      return 0;
    });
    void adoption.then(() => savedWork?.commandsAdopted());
    return adoption;
  };
  const reportLost = ({ reader, sessionId }: SessionRecords): Promise<void> => tasks.reportLostScripts(reader, sessionId).catch((err: unknown) => {
    log.warn("work that a crash ended could not be read; it is left for a later host", { sessionId, errorName: err instanceof Error ? err.name : typeof err });
  });
  const adoptWork = (): Promise<void> => {
    workAdoption ??= savedWork?.adopt().catch((err: unknown) => {
      log.warn("saved scripts could not be read; they are left for a later host", { error: errorMessage(err) });
    }) ?? Promise.resolve();
    return workAdoption;
  };
  const adoptHandedOver = (): Promise<void> => {
    if (handover === undefined || closing) return firstAdoption ?? Promise.resolve();
    firstAdoption ??= adoptWork().then(() => adopt(handover, false)).then((left) => { if (left > 0) retryAdoption(handover, adoptionRetryFirstMs); });
    return firstAdoption;
  };
  const retryAdoption = (host: CommandHandoverHost, delayMs: number): void => {
    if (closing) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void adopt(host, true).then((left) => { if (left > 0) retryAdoption(host, Math.min(delayMs * 2, ADOPTION_RETRY_LONGEST_MS)); });
    }, delayMs);
    retryTimer.unref?.();
  };

  const drain = async (): Promise<void> => {
    // An adoption still registering commands finishes first, so this close
    // hands over or ends what it adopted instead of racing it. Without one,
    // admission stops within the call to close().
    clearTimeout(retryTimer);
    if (firstAdoption) await firstAdoption;
    if (adoption) await adoption;
    await lostReport;
    const handsOver = handover !== undefined && handover.authority.handsOver();
    // The rows of the saved scripts come first, because they name the
    // commands that wait for the scripts. A command that ends
    // meanwhile still reports, because admission stops only after this.
    const saving = handsOver ? savedWork?.save() : undefined;
    if (saving) await saving;
    tasks.stopAdmission();
    abort.abort();
    // Decided and started before any await: the handover reads the running
    // commands now, while each one that has not settled has also not
    // published.
    const handingOver = handsOver ? shellRuntime.handOver(handover, waiterOf) : undefined;
    // Every admitted dispatch is a fiber in this scope, so closing it awaits
    // each one's real settlement. Only then is the registry snapshot stable:
    // a dispatch that registers its task on its way out has already done so.
    await Effect.runPromise(Scope.close(dispatches, Exit.void));
    await handingOver;
    await savedWork?.settled();
    await tasks.terminateAll();
    await shellRuntime.close();
    for (const settle of settles) {
      try {
        await settle();
      } catch (err) {
        // A settle reports settlement, so a rejection means the work it owns
        // already failed. The host still needs the remaining settles drained.
        log.warn("background settle failed during close", { error: errorMessage(err) });
      }
    }
  };

  return {
    signal: abort.signal,
    tasks,
    shell: shellRuntime.client,
    run(work) {
      if (closing) return null;
      return Effect.runSync(Effect.forkIn(work(abort.signal), dispatches));
    },
    addSettle(settle) {
      if (closing) throw new Error("background execution owner is closed; nothing can be registered after close()");
      settles.push(settle);
    },
    adoptHandedOver,
    continueSavedWork(dispatch) {
      if (!closing) savedWork?.continueWith(dispatch);
    },
    savedWorkLent: () => closing ? undefined : savedWork?.lent(),
    async abandonSavedWork(reason) {
      if (!closing) await savedWork?.abandon(reason);
    },
    reportLostScripts() {
      const { records } = options;
      if (records === undefined || closing) return lostReport ?? Promise.resolve();
      // Saved scripts and handed-over commands run still, so their adoption comes first.
      lostReport ??= adoptHandedOver().then(() => reportLost(records));
      return lostReport;
    },
    async release(processId) {
      await adoption;
      const command = tasks.liveCommands().get(processId);
      if (closing || command?.owner !== "host" || command.stoppedBy() !== undefined) return undefined;
      return command.release();
    },
    close() {
      closing ??= drain();
      return closing;
    },
  };
}
