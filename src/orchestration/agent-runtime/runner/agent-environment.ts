import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { SessionNoticeOperation } from "../../../infra/substrate/events/session-notice.js"
import type { UnlandedWork } from "../../../infra/substrate/file-mutations/unlanded-work.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { mergeAbortSignals } from "../../../infra/timing/abort.js"
import type { FirstPartyModuleComposition } from "../../module-contract/module-catalog.js"
import { composeFirstPartyModules } from "../../module-contract/module-composition.js"
import { executionEnvironmentsFromComposition, repeatsMeasurement, type ExecutionEnvironmentLaunch } from "../../module-contract/module-execution-environments.js"
import { WorkNotLanded } from "../handoff-failures.js"
import { landWork } from "../loop/closure/work-landing.js"
import type { ExecutionEnvironment, WorkCopy } from "../tools/environment/execution-environment.js"

const log = Log.create({ service: "work-landing" })

/** The longest that a pause or an end waits for its landing. A landing takes seconds, also for large changes, so a longer
 *  one has stopped. */
const STOP_LANDING_MINUTES = 2

/** How long a Cancel or a deletion waits for the environment of an agent that no process runs to open. Its landing then
 *  has the limit of every end. */
const OPEN_TO_LAND_MS = 120_000

/** Lands the changes of an agent whose turn stopped, and answers what did not land. It waits a bounded time, also for a
 *  landing that hangs, and never rejects. An abort of `leave` ends the wait at once: a later landing brings the changes. */
async function landAtStop(copy: WorkCopy, purpose: "pause" | "end", sessionId: string, leave?: AbortSignal): Promise<UnlandedWork | undefined> {
  try {
    const landing = await landWork(copy, purpose, sessionId, mergeAbortSignals(leave, AbortSignal.timeout(STOP_LANDING_MINUTES * 60_000)))
    return landing.kind === "unlanded" ? landing.work : undefined
  } catch {
    if (leave?.aborted) return undefined
    log.warn("work landing was cut at its time limit", { sessionId, purpose, minutes: STOP_LANDING_MINUTES })
    return { reason: `they did not land within ${STOP_LANDING_MINUTES} minutes`, ...copy.kept() }
  }
}

/** The notice on an agent's session while the agent waits for its environment, with `text` as the environment states it.
 *  Undefined ends the wait. */
function waitNotice(sessionId: string, text: string | undefined): SessionNoticeOperation {
  const id = `environment-wait:${sessionId}`
  return text === undefined ? { type: "resolve", id } : {
    type: "upsert",
    notice: { id, scope: "environment-wait", presentation: "session.environment_wait", severity: "info", title: text, message: "The agent continues by itself." },
  }
}

/** The word on the agent's row for the environment that its tools run in. Undefined takes it off. */
function labelNotice(sessionId: string, label: string | undefined): SessionNoticeOperation {
  const id = `environment:${sessionId}`
  return label === undefined ? { type: "resolve", id } : {
    type: "upsert",
    notice: { id, scope: "environment", presentation: "session.environment", severity: "info", title: label, message: "The agent's tools do not run on this computer." },
  }
}

/** What one subagent or workflow agent works in: the environment that it `shares` with its parent, else what its own
 *  launch opens (ARCH-SESSIONS-058). Only an agent that opened its environment lands and releases it. */
export function createAgentEnvironment(input: Omit<ExecutionEnvironmentLaunch, "repeatsMeasurement" | "onWait"> & {
  readonly composition: Pick<FirstPartyModuleComposition, "contributions" | "installedContributions">
  readonly reader: AsyncEventStateReadSurface
  readonly shares?: ExecutionEnvironment
  readonly onNotice: (operation: SessionNoticeOperation) => void
}) {
  const { composition, reader, shares, onNotice, ...launch } = input
  const { sessionId, executionCwd, continued, commands, signal } = launch
  const contribution = shares ? undefined : executionEnvironmentsFromComposition(composition, continued)
  let current = shares
  let own: WorkCopy | undefined
  // The landing of the handoff decided what becomes of the file changes, so the end lands nothing more.
  let concluded = false
  let unlanded: UnlandedWork | undefined
  /** The agent waits for a Resume in this runtime. */
  let paused = false
  // Set while the environment opens.
  let opening: AbortController | undefined
  const showLabel = (): void => { if (current?.label !== undefined) onNotice(labelNotice(sessionId, current.label)) }
  showLabel()
  return {
    get current() { return current },
    /** The work copy that this agent lands. */
    get own() { return own },
    /** The file changes that did not land, for which the attempt fails. */
    get unlanded() { return unlanded },
    /** Opens the agent's own environment, or finds the commands of a continued child in the one that it shares. Absent
     *  when the launch has nothing to open. After `cutOpen` ended the wait,
     *  `park` holds the agent until a hand-back, and the environment then opens again. Rejects once the launch aborted. */
    open: contribution === undefined ? shares?.workCopy && continued && commands ? async (_park?: () => Promise<void>): Promise<void> => { await shares.workCopy?.continues(sessionId, commands()) } : undefined : (async (park?: () => Promise<void>): Promise<void> => {
      for (;;) {
        const cut = new AbortController()
        opening = cut
        try {
          current = await contribution.open({
            ...launch,
            signal: mergeAbortSignals(cut.signal, signal),
            repeatsMeasurement: () => repeatsMeasurement(composition, reader, { sessionId, executionCwd }),
            onWait: (text) => { onNotice(waitNotice(sessionId, text)) },
          })
          own = current?.workCopy
          signal?.throwIfAborted()
          showLabel()
          return
        } catch (error) {
          if (!park || !cut.signal.aborted || signal?.aborted) throw error
        } finally {
          opening = undefined
        }
        await park()
        signal?.throwIfAborted()
      }
    }),
    /** Ends the wait of an `open` because this runtime leaves. Does nothing when none waits. */
    cutOpen(): void { opening?.abort() },
    /** The agent's handoff was accepted, after its landing. */
    handedOff(): void { concluded = true },
    /** Whether the run ended with `error` because the changes of its handoff could not land. */
    failedToLand(error: unknown): error is WorkNotLanded {
      if (!(error instanceof WorkNotLanded)) return false
      concluded = true
      unlanded = error.work
      return true
    },
    /** Lands the changes of an agent that parks until a Resume. What does not land stays in the copy, and a later landing
     *  brings it. The launch's abort ends the wait. Does nothing for an agent that is paused already. */
    async pause(): Promise<void> {
      if (!own || paused) return
      paused = true
      await landAtStop(own, "pause", sessionId, signal)
    },
    /** The turn of the agent goes on. After a `pause`, its environment then serves its commands and children again. */
    resume(): void {
      if (!paused) return
      paused = false
      if (own && commands) void own.continues(sessionId, commands()).catch((error: unknown) => { log.warn("the environment of a resumed agent did not continue; its next call tries again", { sessionId, error: errorMessage(error) }) })
    },
    /** Ends the agent's use of its environment, once its commands ended. For its own work copy: lands what no handoff landed, then releases the
     *  copy. `stop` is how a run without an accepted handoff ended:
     *  - `ended`: it is over, also by a Cancel, so `unlanded` then names the changes that do not land.
     *  - `paused`: it waits for a Resume, and changes that do not land stay in the copy.
     *  - `parked`: as `paused`, after `pause` landed the changes.
     *  - `handed_over`: this runtime leaves and the next one continues it, so nothing lands. */
    async end(stop: "ended" | "paused" | "parked" | "handed_over"): Promise<void> {
      if (current?.label !== undefined) onNotice(labelNotice(sessionId, undefined))
      if (!own) {
        if (stop !== "handed_over") shares?.workCopy?.childEnded(sessionId)
        return
      }
      if (concluded || stop === "ended") {
        if (!concluded) unlanded = await landAtStop(own, "end", sessionId)
        own.release("settled")
        return
      }
      if (stop === "paused") await landAtStop(own, "pause", sessionId)
      own.release(stop === "handed_over" ? stop : "paused")
    },
  }
}

/** Lands what the environment of an agent that no process runs still keeps, because no Resume brings it after a Cancel or a
 *  deletion, and releases that environment. Undefined when there was nothing to land: no installed module contributes
 *  environments, or the agent had none of its own. Never rejects, and waits a bounded time. */
export async function landKeptWork(agent: Pick<ExecutionEnvironmentLaunch, "sessionId" | "projectRoot" | "executionCwd" | "publishes" | "needsThisComputer" | "replacedSession"> & {
  readonly reader: AsyncEventStateReadSurface
}): Promise<{ readonly unlanded?: UnlandedWork } | undefined> {
  const environment = createAgentEnvironment({
    ...agent, composition: composeFirstPartyModules(), headless: false, continued: true, settles: true, signal: AbortSignal.timeout(OPEN_TO_LAND_MS),
    // No agent row waits: the run is over.
    onNotice: () => {},
  })
  if (!environment.open) return undefined
  try {
    await environment.open()
  } catch (error) {
    log.warn("the environment of an ended agent did not open to land its work", { sessionId: agent.sessionId, error: errorMessage(error) })
    return { unlanded: { reason: `the agent's environment did not open: ${errorMessage(error)}`, files: [] } }
  }
  if (!environment.own) return undefined
  await environment.end("ended")
  return environment.unlanded ? { unlanded: environment.unlanded } : {}
}
