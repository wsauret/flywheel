import { createOrderedLane } from "../../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../../../infra/diagnostics/repeat-coalescer.js"
import { awaitWithAbortSignal, mergeAbortSignals } from "../../../../../infra/timing/abort.js"
import type { ToolAttributionIdentity } from "../../../../agent-runtime/tools/types.js"
import { MachineLost } from "../../connection/machine-connection.js"
import { SCRATCH_LIMIT } from "../../connection/machine-scratch.js"
import type { Machine, MachineFilesStart } from "../../connection/machine.js"
import type { Answer } from "../../messages/messages.js"
import type { ConflictTurns } from "../../landing/conflict-turns.js"
import type { LandingRecordTarget } from "../../landing/landing-record.js"
import type { AgentWork, WorkLandings } from "../../landing/work-landings.js"
import { createCaptureTimer } from "./capture-timer.js"

const log = Log.create({ service: "cloud-machine-work" })

/** The new conflict that ends the attempt, instead of another refusal (PI-CLOUD-012). */
const LAST_CONFLICT = 3
/** The refusal in a row for one unresolved state that ends the attempt. */
const LAST_BLOCK = 3

/** How often a landing is made in a row while the session's store refuses its record, and the wait before each repeat,
 *  which grows with their number. */
const RECORD_ATTEMPTS = 3
const RECORD_WAIT_MS = 500

interface WorkPosition {
  /** The state that the machine last received, or the last capture that landed. */
  readonly base: string
  /** The files of the last conflict, which the agent may not have resolved yet. */
  readonly conflicts: readonly string[]
  /** New conflicts since the last landing. */
  readonly conflicted: number
  /** Refusals since the last new conflict or landing. */
  readonly blocked: number
}

/** Where the files of an agent's machine stand. A caller that wants to continue after a restart stores each one. */
export interface WorkState extends WorkPosition {
  /** The state after a merge that the machine was asked for and did not confirm. */
  readonly merging?: WorkPosition
}

export const firstWorkState = (base: string): WorkState => ({ base, conflicts: [], conflicted: 0, blocked: 0 })

/** The state from which another attempt continues work that did not land. It has all its tries again. */
export const nextAttempt = (state: WorkState): WorkState => ({ ...state, conflicted: 0, blocked: 0 })

/** The newest files of a machine as this computer holds them, from which another machine can continue after a loss
 *  (`WorkLandings.restore`). */
export interface HeldCapture extends Pick<AgentWork, "base" | "work" | "pack"> {
  /** The files that differ from the base, for a person. A large change names only the first ones. */
  readonly changed: readonly string[]
  readonly conflicts: readonly string[]
  /** These changes were too large to reach this computer, and are lost with the machine. */
  readonly omitted: readonly string[]
  readonly atMs: number
}

/** An entry of a scratch folder that does not cross to this computer. */
type LeftScratch = Answer<"scratch">["left"][number]

/** What came to this computer before a planned end of a machine. */
interface Brought {
  /** The newest capture has the files as they are now. */
  readonly captured: boolean
  /** The scratch entries that an end of the machine loses, one line of a list for the agent each. */
  readonly lost: readonly string[]
  /** Why a part is only on the machine that could come, or is not stored here for the next runtime. */
  readonly failure?: Error
}

type LandingPurpose = "handoff" | "child" | "pause" | "end"
interface Unlanded { readonly kind: "unlanded"; readonly work: { readonly reason: string; readonly files: readonly string[]; readonly kept?: string } }
export type Landed = { readonly kind: "landed" } | Unlanded | { readonly kind: "refused"; readonly text: string }

/** The files of one agent between its machine and its directory here. */
export interface MachineWorkCopy {
  /** Brings the machine to the prepared start, with what the session's scratch folder holds here. A call that is made
   *  meanwhile waits on the machine. `setupFailure`: the end of the output of a setup script that failed, which the agent
   *  must learn, because the machine lacks what the script installs. */
  start(start: MachineFilesStart, scratchDir: string, signal?: AbortSignal): Promise<{ readonly setupFailure?: string }>
  /** The newest capture since the last landing, or undefined for none. After a merge it still has the base from before. */
  readonly newest: HeldCapture | undefined
  /** Brings what only the machine has, before a planned end of it: the files as they are now, and the scratch files.
   *  Never rejects. */
  bring(): Promise<Brought>
  /** Merge newer project files in place, without replacing a running command or publishing a local edit.
   *  Supply `onBlocked` to allow repairs when a partial capture would otherwise reject the call. */
  refresh(changes: WorkLandings["refresh"], onBlocked?: (notice: string) => void): Promise<readonly string[]>
  /** A call that can write ended. */
  wrote(): void
  /** Whether a command of the agent runs now. */
  commandRuns(running: boolean): void
  /** The worktrees, branches, commits, stashes, and scratch files that no landing brings back, as text for the agent
   *  (ARCH-TOOLS-099). Each is named once. */
  leftBehind(signal?: AbortSignal): Promise<string | undefined>
  /** Lands the files as they are now. Only the agent of a handoff or of a child's launch can act on a refusal. An abort
   *  rejects at once, and a landing that runs then still ends, so that its result is known to the next one. */
  land(purpose: LandingPurpose, signal?: AbortSignal): Promise<Landed>
  /** Captures nothing more, and gives up what the machine did not answer yet, because no answer comes while the connection
   *  is down. Settles once no landing changes the directory, also one whose caller left. */
  stop(): Promise<void>
}

export interface MachineWorkInput {
  readonly machine: Pick<Machine, "work" | "scratch">
  readonly landings: Pick<WorkLandings, "land">
  readonly turns: ConflictTurns
  readonly directory: string
  /** The id of the agent's session. */
  readonly agent: string
  readonly state: WorkState
  /** The newest capture that an earlier machine or runtime left. */
  readonly newest?: HeldCapture | undefined
  /** Stores a new state. The files change on the machine only after it settled. `landed`: the project has the work, so no
   *  earlier capture counts any more. */
  readonly save?: (state: WorkState, landed: boolean) => Promise<void>
  /** Stores each capture, for a runtime that comes after this one. */
  readonly keep?: (held: HeldCapture) => Promise<void>
  /** Read at each landing, because the sessions that work on the machine can become more. */
  readonly record?: () => LandingRecordTarget | undefined
  readonly attribution?: () => ToolAttributionIdentity | undefined
  /** Whether the agent waits until another one resolved a conflict in the same files. */
  readonly onTurnWait: (waits: boolean) => void
  readonly intervalMs?: number
}

/** Joins the captures, landings, and conflicts of one agent. Its landings run one at a time, in the order of the calls. */
export function createMachineWork({ machine, landings, turns, directory, agent, save = async () => {}, keep = async () => {}, record, attribution, onTurnWait, intervalMs, ...input }: MachineWorkInput): MachineWorkCopy {
  const lane = createOrderedLane()
  const named = new Set<string>()
  let state = input.state
  let newest = input.newest
  // A repair can be the last tool call. A clean capture alone does not mean the chat saw the waiting edits.
  let pending: readonly string[] | undefined
  /** Whether `newest` is stored. The machine or runtime that left it can have failed to store it. */
  let isKept = false
  const stopped = new AbortController()
  const failures = coalesceRepeats<string>({
    windowMs: 60_000,
    first: (operation, reason) => log.warn("the files of a cloud machine could not be captured", { sessionId: agent, operation, reason }),
    repeated: (operation, { count, windowMs }) => log.info("cloud machine file transfers kept failing", { sessionId: agent, operation, repeats: count, windowMs }),
  })

  const enter = async (next: WorkState, landed = false): Promise<void> => {
    await save(next, landed)
    state = next
  }

  /** The answer to a request that has no effect here, or a rejection after `stop`. */
  const untilStop = async <T>(request: Promise<T>): Promise<T> => {
    const { promise: given, reject } = Promise.withResolvers<never>()
    // One turn later, because a loss of the machine also leads to a stop, and the caller acts on the loss.
    const giveUp = (): void => { setImmediate(reject, stopped.signal.reason) }
    if (stopped.signal.aborted) giveUp()
    else stopped.signal.addEventListener("abort", giveUp, { once: true })
    try { return await Promise.race([request, given]) } finally { stopped.signal.removeEventListener("abort", giveUp) }
  }

  /** Asks for the files as they are now. Undefined: the machine was merged with a state that this side does not know. */
  const take = async () => {
    const { base, conflicts } = state
    const since = newest?.base === base ? newest.work : base
    const { value, bytes } = await untilStop(machine.work.capture({ base, since, conflicts }))
    if (value.kind === "other-base") return undefined
    const omitted = value.omitted ?? []
    if (value.kind === "captured") {
      newest = { base, work: value.commit, pack: bytes, changed: value.changed, conflicts, omitted, atMs: Date.now() }
      isKept = false
    } else if (newest?.base === base) newest = { ...newest, omitted, atMs: Date.now() }
    else if (newest) {
      // The merge left exactly the project's files. The pre-merge capture must not reappear after a loss.
      await enter(state, true)
      newest = undefined
    }
    if (newest && !isKept) await keep(newest).then(() => {
      isKept = true
      failures.end("keep")
    }, (error: unknown) => { failures.observe("keep", failureKind(error)) })
    return { value, held: newest?.base === base ? newest : undefined }
  }

  /** The files now, also after a restart of this computer cut off a merge that the machine did all the same. */
  const takeNow = async () => {
    const taken = await take()
    if (taken) return taken
    if (state.merging) {
      await enter(state.merging)
      const merged = await take()
      if (merged) return merged
    }
    throw new Error("The cloud machine holds files that were merged with another state of the project")
  }

  const timer = createCaptureTimer(async () => {
    try {
      // A capture can finish a pending merge, so it takes its turn with landings that change the same state.
      await lane.run(takeNow)
      failures.end("capture")
    } catch (error) {
      if (!stopped.signal.aborted) failures.observe("capture", failureKind(error))
    }
  }, intervalMs)

  const bringScratch = async (signal?: AbortSignal): Promise<readonly LeftScratch[]> => {
    try {
      const left = await machine.scratch.take(mergeAbortSignals(signal, stopped.signal))
      failures.end("scratch")
      return left
    } catch (error) {
      if (!(error instanceof MachineLost) && !signal?.aborted) failures.observe("scratch", failureKind(error))
      throw error
    }
  }
  /** The project's files must still land when a scratch entry cannot come back. */
  const takeScratch = async (signal?: AbortSignal): Promise<readonly LeftScratch[] | undefined> => await bringScratch(signal).catch((error: unknown) => {
    if (error instanceof MachineLost || signal?.aborted) throw error
    return undefined
  })

  const merge = async (merging: WorkPosition, pack: Uint8Array) => {
    const { base } = state
    await enter({ ...state, merging })
    const { value } = await untilStop(machine.work.merge({ base, project: merging.base }, pack))
    await enter({ ...merging, conflicts: value.conflicts })
    timer.wrote()
    return value.conflicts
  }

  const landNow = async (purpose: LandingPurpose, signal?: AbortSignal): Promise<Landed> => {
    const agentCanAct = purpose === "handoff" || purpose === "child"
    const { value, held } = await takeNow()
    const { base } = state
    const land = (options: Pick<AgentWork, "final" | "unlandable">) => {
      const credited = attribution?.()
      const target = record?.()
      return landRecorded(landings, {
        directory, agent, base, work: held?.work ?? base, pack: held?.pack ?? new Uint8Array(0), ...options,
        ...(target ? { record: target } : {}), ...(credited ? { attribution: credited } : {}),
      })
    }
    /** Leaves the work on the machine for the agent to act on, or keeps it here when nobody can. */
    const block = async (reason: string, files: readonly string[]): Promise<Landed> => {
      if (agentCanAct && state.blocked + 1 < LAST_BLOCK) {
        await enter({ ...state, blocked: state.blocked + 1 })
        return { kind: "refused", text: `${reason}: ${files.join(", ")}` }
      }
      const kept = held ? await land({ unlandable: { reason, files } }) : undefined
      return unlanded(reason, files, kept?.kind === "failed" ? kept.kept : undefined)
    }

    await takeScratch()
    if (value.omitted?.length) return block("The changes to these files are too large to send. They exist only on the cloud machine and are lost with it. Delete or shrink the files, or let the project ignore them", value.omitted)
    if (value.unresolved.length > 0) return block("These files still have conflict markers, or a note beside them whose name ends in .flywheel-conflict", value.unresolved)
    if (value.unread.length > 0) return block("The cloud machine cannot read these files, so they cannot reach the project. Make them readable, or delete them", value.unread)

    if (pending && agentCanAct) return block("Read the newer project changes before handing off or starting another agent", pending)

    const attempt = () => land({ final: !agentCanAct || state.conflicted + 1 >= LAST_CONFLICT })
    const published = new Set<string>()
    let landing = await attempt()
    // After a wait the project has the work of the agent before, so the merge that came before it counts for nothing.
    while (landing.kind === "conflict" && !await turns.take(directory, agent, landing.conflicts.map(({ path }) => path), { signal: mergeAbortSignals(signal, stopped.signal), onWait: onTurnWait })) {
      for (const path of landing.published) published.add(path)
      landing = await attempt()
    }
    for (const path of landing.published) published.add(path)
    switch (landing.kind) {
      case "landed":
        // The base stays, so that the next landing covers and records the whole work.
        if (landing.unrecorded !== undefined) return unlanded(unrecordedReason(landing.unrecorded), [...published])
        await enter(firstWorkState(landing.base), true)
        newest = undefined
        return { kind: "landed" }
      case "failed": return unlanded(landing.reason, landing.files, landing.kept)
      case "conflict": {
        const paths = landing.conflicts.map(({ path }) => path)
        const merging = { base: landing.base, conflicts: paths, conflicted: state.conflicted + 1, blocked: 0 }
        try {
          await merge(merging, landing.pack)
        } catch (error) {
          if (error instanceof MachineLost || stopped.signal.aborted) throw error
          const reason = `The newer files of the project could not be merged into the machine's: ${errorMessage(error)}`
          const kept = await land({ unlandable: { reason, files: paths } })
          return unlanded(reason, paths, kept.kind === "failed" ? kept.kept : undefined)
        }
        return { kind: "refused", text: conflictText(state.conflicts, [...published]) }
      }
    }
  }

  return {
    async start(start, scratchDir, signal) {
      const [{ value }] = await Promise.all([machine.work.start(start, signal), machine.scratch.send(scratchDir, signal)])
      return value
    },
    get newest() { return newest },
    refresh: (changes, onBlocked) => lane.run(async () => {
      if (state.merging) await takeNow()
      const update = await changes(directory, agent, state.base, stopped.signal)
      if (!update) {
        pending = undefined
        return []
      }
      // Keep the pre-merge files for recovery until a capture confirms the new base.
      const { value } = await takeNow()
      if (value.unread.length || value.omitted?.length) {
        // Leave the base unchanged. The next call retries the update after the agent repairs the files.
        const notice = [
          "Newer project changes are waiting. Use this workspace only to repair these files, then read the updated files.",
          ...(value.omitted?.length ? [`Shrink or delete these oversized files: ${value.omitted.join(", ")}`] : []),
          ...(value.unread.length ? [`Make these files readable or delete them: ${value.unread.join(", ")}`] : []),
        ].join("\n")
        pending = update.changed
        if (!onBlocked) throw new Error(notice)
        onBlocked(notice)
        return []
      }
      if (value.unresolved.length) return value.unresolved
      // If the reply is lost, check every changed path for markers until a capture confirms the merge.
      const conflicts = await merge({ ...state, base: update.project, conflicts: update.changed }, update.pack)
      await takeNow()
      pending = undefined
      return conflicts
    }),
    wrote: timer.wrote,
    commandRuns: timer.commandRuns,
    async bring() {
      const [files, scratch] = await Promise.allSettled([lane.run(takeNow), bringScratch()])
      const failed = [files, scratch].find((part) => part.status === "rejected")
      const failure = failed ? asError(failed.reason) : newest !== undefined && !isKept ? new Error("This computer could not store them.") : undefined
      return {
        captured: files.status === "fulfilled",
        lost: scratch.status === "fulfilled" ? scratch.value.map(leftScratchText) : ["- Some scratch files could not be brought back."],
        ...(failure === undefined ? {} : { failure }),
      }
    },
    async stop() {
      timer.stop()
      stopped.abort(new Error("The work on the files of the cloud machine was stopped."))
      await lane.settled()
      turns.release(directory, agent)
      failures.end()
    },
    land: (purpose, signal) => {
      signal?.throwIfAborted()
      return awaitWithAbortSignal(lane.run(async () => {
        let resolves = false
        try {
          const landed = await landNow(purpose, signal)
          resolves = landed.kind === "refused"
          return landed
        } finally {
          // Only an agent that has a conflict to resolve keeps the others waiting.
          if (!resolves) turns.release(directory, agent)
        }
      }), signal)
    },
    async leftBehind(signal) {
      const { value: { items } } = await machine.work.leftovers(signal)
      const scratch = await takeScratch(signal)
      const lines = [
        ...items.map(({ kind, name, detail }) => ({ key: `${kind} ${name}`, text: `- ${kind} ${name}: ${detail}` })),
        ...scratch === undefined
          ? [{ key: "scratch", text: "- Some scratch files could not be brought back to the project's computer." }]
          : scratch.map((entry) => ({ key: `scratch ${entry.path}`, text: leftScratchText(entry) })),
      ].filter(({ key }) => !named.has(key))
      if (lines.length === 0) return undefined
      for (const { key } of lines) named.add(key)
      return [
        "These exist only on your cloud machine, and your handoff does not bring them to the project:",
        ...lines.map(({ text }) => text),
        "The files in your directory reach the project as uncommitted changes, also those that you committed on your current branch. If one of the items above is part of your work, bring its content into the files of your directory. Otherwise state in your handoff why it is not needed.",
      ].join("\n")
    },
  }
}

/** Why an entry of a scratch folder stays on the machine, as one line of a list for the agent. */
const leftScratchText = ({ path, bytes, reason }: LeftScratch): string =>
  `- scratch ${path}: ${reason === "repository" ? "it holds a Git repository" : `${Math.ceil(bytes / 1024 / 1024)} MB, and the limit for scratch files is ${SCRATCH_LIMIT} together`}`

/** Lands work, and again while the record of it is refused: only the same work from the same base completes the record, and
 *  the agent would change more after an answer. `published` names the files of every attempt. */
async function landRecorded(landings: Pick<WorkLandings, "land">, work: AgentWork) {
  const published = new Set<string>()
  for (let attempt = 1; ; attempt += 1) {
    const landing = await landings.land(work)
    for (const path of landing.published) published.add(path)
    if (landing.unrecorded === undefined || attempt === RECORD_ATTEMPTS) return { ...landing, published: [...published] }
    await Bun.sleep(RECORD_WAIT_MS * attempt)
  }
}

/** Lands the newest capture of an agent whose machine is gone or cannot be reached any more. Nobody can resolve a conflict,
 *  so what does not land is kept. */
export async function landHeld(landings: Pick<WorkLandings, "land">, held: HeldCapture | undefined, target: Pick<AgentWork, "directory" | "agent" | "record" | "attribution">): Promise<{ readonly kind: "landed" } | Unlanded> {
  if (held === undefined) return { kind: "landed" }
  const { base, work, pack, conflicts, omitted } = held
  const unlandable = omitted.length > 0 ? { reason: "The changes to these files were too large to leave the cloud machine, which is gone", files: omitted }
    // Only the machine can tell whether the agent resolved them.
    : conflicts.length > 0 ? { reason: "These files can still have conflict markers", files: conflicts } : undefined
  const landing = await landRecorded(landings, { ...target, base, work, pack, final: true, ...(unlandable ? { unlandable } : {}) })
  if (landing.kind === "conflict") throw new Error("A final landing answered a conflict")
  if (landing.kind === "failed") return unlanded(landing.reason, landing.files, landing.kept)
  return landing.unrecorded === undefined ? { kind: "landed" } : unlanded(unrecordedReason(landing.unrecorded), landing.published)
}

const unrecordedReason = (error: string): string => `They are in the directory, but the session could not record them: ${error}`

const asError = (error: unknown): Error => error instanceof Error ? error : new Error(errorMessage(error))

const failureKind = (error: unknown) => error instanceof MachineLost ? error.reason : error instanceof Error ? error.constructor.name : typeof error

const unlanded = (reason: string, files: readonly string[], kept?: { readonly gitDir: string; readonly commit: string }): Unlanded =>
  ({ kind: "unlanded", work: { reason, files, ...(kept ? { kept: `commit ${kept.commit} in ${kept.gitDir}` } : {}) } })

function conflictText(files: readonly string[], published: readonly string[]): string {
  return [
    `Conflicts: ${files.join(", ")}`,
    "Your files now hold the newer changes of the project too. Where both changed the same lines, both versions stand between the markers <<<<<<< project and >>>>>>> yours. A file that is not text, or that one side deleted or renamed, has a note beside it whose name ends in .flywheel-conflict. Resolve each file, and delete each note.",
    ...(published.length > 0 ? [`These files of yours are in the project already: ${published.join(", ")}`] : []),
  ].join("\n")
}