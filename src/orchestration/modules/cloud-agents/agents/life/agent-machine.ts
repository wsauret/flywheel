/** The machine of one agent, from its request to its end (ARCH-RUNTIME-099 to 101): it starts one, replaces it after a
 *  loss, lets it rest while the agent waits for a Resume, and keeps what did not land. */

import { isDeepStrictEqual } from "node:util"
import { createOrderedLane } from "../../../../../infra/async/ordered-lane.js"
import { DebugLog } from "../../../../../infra/diagnostics/debug-log.js"
import type { MachineMemory } from "../../../../../protocol/modules/cloud-agents.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { resolveSessionDir, sessionScratchDir } from "../../../../../infra/platform/files/paths.js"
import { abortableSleep, awaitWithAbortSignal } from "../../../../../infra/timing/abort.js"
import type { ToolAttributionIdentity } from "../../../../agent-runtime/tools/types.js"
import type { BackgroundWorkRegistry } from "../../../../session/control/background-work/background-work.js"
import type { CloudPlace } from "../../aws/identity/identity-store.js"
import { getMachine, hasEnded, type RunningMachine } from "../../aws/machines.js"
import { MachineLost } from "../../connection/machine-connection.js"
import type { MachineSession } from "../../connection/machine-session.js"
import type { Machine } from "../../connection/machine.js"
import type { AgentWork } from "../../landing/work-landings.js"
import { LONGEST_LIFE_MS } from "../machine-limits.js"
import { createMachineWork, firstWorkState, landHeld, nextAttempt, type HeldCapture, type Landed, type MachineWorkCopy } from "../files/machine-work.js"
import { afterLoss, notePlacement, resumePoint, type AgentState, type MachineFolders } from "./agent-state.js"
import { formerCommandsText, formerFilesText, projectAt, stayingFor } from "./former-machine.js"
import { changeText, memoryText, setupFailureText, type ChangeCause } from "./loss-text.js"
import type { MachineHold } from "./machine-holds.js"
import { createMachineLauncher, prepareAgentSource, type MachineEvents, type MachineProject } from "./machine-launch.js"
import { refusesIdentity } from "./request-machine.js"

const log = Log.create({ service: "cloud-agents" })

/** The lost machines without progress between them after which the attempt fails (PI-CLOUD-014). */
const MOST_LOSSES = 3
/** A machine this old is replaced at the next moment without a call or a command, and at the second age at any moment. AWS
 *  ends it at eight hours, and the last capture of a large directory takes some seconds. */
const RENEW_MS = LONGEST_LIFE_MS - 30 * 60_000
const FORCED_RENEW_MS = LONGEST_LIFE_MS - 5 * 60_000
/** The wait before AWS is asked again for a machine, after a question that failed. */
const ASK_AGAIN_MS = 5_000

/** The machine under a call changed, or must change first. The message tells the agent what became of its files. */
export class MachineChanged extends Error {}

/** A machine that has the agent's files. */
interface Placed {
  readonly machine: Machine
  readonly hold: MachineHold
  readonly work: MachineWorkCopy
  /** When this runtime found the machine, for one with the former paths of the project (`former-machine.ts`). */
  readonly formerSince?: number
}

/** Where the agent's files are. `unseen`: an earlier runtime left a state, and nobody looked for its machine yet.
 *  `absent`: on no machine. `busy`: this changes now.
 *  `resting`: on a machine that nothing reaches, so that AWS suspends it. */
type Stand =
  | { readonly kind: "unseen" }
  | { readonly kind: "absent" }
  | { readonly kind: "busy"; readonly done: Promise<void> }
  | { readonly kind: "placed" | "resting"; readonly placed: Placed }
  | { readonly kind: "failed"; readonly error: Error }

/** A session that works on the machine: the agent's own, or that of a child in its directory. */
interface Member {
  readonly registry: BackgroundWorkRegistry
  readonly unobserve: () => void
  /** `complete`: the registry holds each command that an earlier runtime left on the machine. */
  on?: { readonly machine: Machine; readonly session: MachineSession; complete: boolean }
}

/** What the agent must learn, for each session in its own words. `refuses`: a handoff before the agent knows it would hand
 *  off files that it did not see. */
interface Told { readonly text: (sessionId: string) => string; readonly refuses: boolean }

export interface AgentMachineCall {
  /** The call can change files. */
  readonly writes?: boolean
  /** The call runs a command. */
  readonly runs?: boolean
  readonly signal?: AbortSignal | undefined
  readonly attribution?: ToolAttributionIdentity | undefined
}

export interface AgentMachine {
  readonly workTree: string
  /** Starts the machine, or finds the one that an earlier runtime left, so that a later call waits less. */
  begin(): void
  /** The reason that ended the agent's use of machines, after which the attempt fails. */
  readonly failure: Error | undefined
  /** Asks the machine about its files, once it has them. The machine does not rest before the answer. */
  inspect<T>(question: (machine: Machine) => Promise<T>): Promise<T>
  /** Runs one tool call of a session on the machine, and waits until there is one.
   *  @throws {MachineChanged} For a call that a loss cut, and for one that cannot run yet after the project moved: commands
   *  still run on the machine with the former paths, or its files did not get here. */
  call<T>(sessionId: string, registry: BackgroundWorkRegistry, call: AgentMachineCall, act: (session: MachineSession) => Promise<T>): Promise<T>
  /** What a session did not learn yet of a change of the machine. Each text is told once. */
  news(sessionId: string): string | undefined
  /** A session continues on this machine, which wakes or is replaced first when the agent goes on after a `pause`. Settles once `registry` holds its commands that still run there. */
  continues(sessionId: string, registry: BackgroundWorkRegistry, signal?: AbortSignal): Promise<void>
  /** Ends the commands of a child that worked here. */
  leaves(sessionId: string): void
  leftBehind(signal?: AbortSignal): Promise<string | undefined>
  /** After an `end` begins, the agent gets no machine any more, and its work lands from the last capture when it has none. */
  land(purpose: "handoff" | "child" | "pause" | "end", signal?: AbortSignal): Promise<Landed>
  kept(): { readonly files: readonly string[]; readonly kept?: string }
  /** Lets go of the machine. `settled` ends it, and forgets the agent unless some work did not land. Otherwise the machine
   *  stays for the next `createAgentMachine` of the session. Settles once that is durable. */
  release(cause: "settled" | "paused" | "handed_over"): Promise<void>
}

export interface AgentMachineInput {
  readonly project: MachineProject
  readonly sessionId: string
  readonly place: CloudPlace
  /** The top of the agent's work tree, by its canonical path. */
  readonly workTree: string
  /** What an earlier run or runtime left of the agent. */
  readonly state: AgentState | undefined
  /** The main chat incorporates project changes before each workspace call. */
  readonly chat?: boolean
  /** The agent's run is over, so its work only lands and no machine starts. */
  readonly over?: boolean
  /** Hears what the agent waits for, and undefined when the wait ends. */
  readonly onWait: (text: string | undefined) => void
}

export function createAgentMachine({ project, sessionId, place, workTree, onWait, ...input }: AgentMachineInput): AgentMachine {
  const { states, holds, ends, live, landings, turns, now, sleep = abortableSleep } = project
  /** Aborts when this object lets go of the agent. */
  const left = new AbortController()
  const aws = project.awsOf(place)
  const folders: MachineFolders = { workTree, stateDir: project.stateDir }
  const launcher = createMachineLauncher({ project, sessionId, place, workTree, ends, signal: left.signal })
  const members = new Map<string, Member>()
  const story: Told[] = []
  /** How much of the story each session knows. */
  const known = new Map<string, number>([[sessionId, 0]])
  let state = input.state
  let stand: Stand = state ? { kind: "unseen" } : { kind: "absent" }
  /** The work that no landing brought to the project, while no machine has it. `turn` gives it to a machine and takes it
   *  back, so that a landing from the machine leaves none of it behind. */
  let held: HeldCapture | undefined
  /** A machine is on its way. */
  let starting = false
  /** Settles once the agent's story holds the last change of the machine. */
  let changed: Promise<void> = Promise.resolve()
  /** Why a machine is of no use any more. The news can come before the agent has the machine. */
  const losses = new WeakMap<Machine, MachineLost | Error>()
  const reports = new WeakMap<Machine, MachineMemory>()
  let paused = false
  /** Aborts when the agent ends, because no machine comes to it after that. */
  const over = new AbortController()
  if (input.over) over.abort()
  /** Ends what only another machine needs. */
  const unneeded = AbortSignal.any([left.signal, over.signal])
  let calls = 0
  let commandCalls = 0
  let credit: ToolAttributionIdentity | undefined
  let conversationId: string | undefined
  /** The commands on the machine, by their session. Those from before this runtime count until their session took them over. */
  const running = new Map<string, readonly string[]>(Object.entries(state?.placedOn?.commands ?? {}))
  let limits: readonly ReturnType<typeof setTimeout>[] = []

  /** One write at a time, each made from the state that the one before it left. */
  const saves = createOrderedLane()
  const save = (change: () => AgentState): Promise<void> => saves.run(async () => {
    const next = change()
    if (next === state) return
    await states.write(sessionId, next)
    state = next
  })
  const own = (): AgentState => {
    if (state === undefined) throw new Error("The agent has no files on a cloud machine.")
    return state
  }
  /** Records what a later runtime must know of the machine. A record that the store refuses fails nothing here: without it
   *  that runtime tells the agent less exactly what became of the machine. */
  const note = async (about: Parameters<typeof notePlacement>[1]): Promise<void> => {
    await save(() => notePlacement(own(), about)).catch(() => {})
  }
  const placedNow = (): Placed | undefined => stand.kind === "placed" || stand.kind === "resting" ? stand.placed : undefined
  const keepFrom = ({ work }: Placed): void => { held = resumePoint(own().work, work.newest).held }

  const target = (): Pick<AgentWork, "directory" | "agent" | "record" | "attribution"> => ({
    directory: workTree, agent: sessionId, ...(credit ? { attribution: credit } : {}),
    ...(conversationId === undefined ? {} : { record: { writer: project.writerOf(sessionId), repositoryObservers: project.repositoryObservers, conversationId, sessionIds: [...new Set([sessionId, ...known.keys()])] } }),
  })

  const identify = async (): Promise<void> => { conversationId ??= await project.conversationOf(sessionId) }

  /** Takes the commands of each session that is back from its registry. A session that is not back yet keeps its record. */
  const countCommands = ({ machine }: Placed): void => {
    for (const [id, member] of members) if (member.on?.machine === machine && member.on.complete) running.set(id, commandsOf(member).map(({ meta }) => meta.summary ?? meta.description))
  }
  const commandsOf = ({ registry }: Member) => [...registry.liveCommands().values()].filter(({ owner }) => owner === "machine")
  const commandsRun = (): boolean => commandCalls > 0 || [...members.values()].some((member) => commandsOf(member).length > 0)

  const settleMemory = ({ machine, hold }: Placed, cause: "lost" | "limit" | "moved" | "rested" | "settled"): MachineMemory | undefined => {
    const memory = reports.get(machine)
    if (memory) DebugLog.record({ type: "cloud_machine.memory.settled", sessionId, payload: { machineId: hold.machineId, cause, ...memory } })
    return memory
  }

  const tell = (cause: ChangeCause, commands: ReadonlyMap<string, readonly string[]> = new Map(running), memory?: MachineMemory): void => {
    const change = { cause, held, now: now(), memory }
    story.push({ refuses: true, text: (id) => changeText({ ...change, commands: commands.get(id) ?? [] }) })
  }
  const news = (id: string): string | undefined => {
    const texts = story.slice(known.get(id) ?? story.length).map(({ text }) => text(id))
    known.set(id, story.length)
    return texts.length === 0 ? undefined : texts.join("\n")
  }

  /** Changes where the files are. Calls that come meanwhile wait for its end. */
  const turn = (change: () => Promise<Stand>): Promise<void> => {
    const before = placedNow()
    if (before) keepFrom(before)
    const done = change().catch((error: unknown): Stand => {
      if (left.signal.aborted) return { kind: "absent" }
      if (refusesIdentity(error)) live.refused(place, errorMessage(error))
      log.warn("an agent gets no cloud machine any more", { sessionId, reason: errorMessage(error) })
      return { kind: "failed", error: error instanceof Error ? error : new Error(errorMessage(error)) }
    }).then((next) => {
      stand = next
      if (next.kind !== "placed") return
      held = undefined
      const early = losses.get(next.placed.machine)
      if (early) onLoss(next.placed, early)
      else {
        watchLimit(next.placed)
        settle()
      }
    })
    stand = { kind: "busy", done }
    return done
  }

  /** The machine when it runs, or undefined when AWS says that it ended. A question that failed is repeated. */
  const ask = async (machineId: string): Promise<RunningMachine | undefined> => {
    for (;;) {
      try {
        const machine = await awaitWithAbortSignal(getMachine(aws, machineId), left.signal)
        live.accepted(place)
        return machine && !hasEnded(machine) ? machine : undefined
      } catch (error) {
        if (left.signal.aborted || refusesIdentity(error)) throw error
        await sleep(ASK_AGAIN_MS, left.signal)
      }
    }
  }

  const workOn = (machine: Machine): MachineWorkCopy => createMachineWork({
    // What the agent wrote into a scratch folder comes to where that folder is now.
    machine: { work: machine.work, scratch: { send: machine.scratch.send, take: async (signal) => await machine.scratch.take(signal, project.stateDir) } },
    landings, turns, directory: workTree, agent: sessionId, state: own().work, newest: held,
    save: async (work, landed) => {
      await save(() => ({ ...own(), work }))
      if (landed) await states.dropCapture(sessionId)
    },
    keep: (capture) => states.keep(sessionId, workTree, capture),
    record: () => target().record, attribution: () => credit,
    onTurnWait: (waits) => { onWait(waits ? "Waiting to merge" : undefined) },
  })

  const events: MachineEvents = {
    memory(report, machine) {
      const killed = report.kills - (reports.get(machine)?.kills ?? 0)
      reports.set(machine, report)
      if (killed > 0) story.push({ refuses: false, text: () => memoryText(killed, report.totalBytes) })
    },
    lost: (loss, machine) => { hear(machine, loss) },
    refused: (error, machine) => {
      live.refused(place, error.message)
      hear(machine, error)
    },
  }
  function hear(machine: Machine, loss: MachineLost | Error): void {
    losses.set(machine, loss)
    // No socket to it opens any more, so nothing may wait for its answer.
    if (!(loss instanceof MachineLost)) machine.close()
    if (stand.kind === "placed" && stand.placed.machine === machine) onLoss(stand.placed, loss)
  }

  /** Looks for the machine that an earlier runtime left. */
  const find = async (): Promise<Stand> => {
    const agent = own()
    await identify()
    held = resumePoint(agent.work, await states.capture(sessionId)).held
    if (agent.settled) {
      tell("kept")
      return { kind: "absent" }
    }
    // The exit came before the first machine had the files.
    if (agent.placedOn === undefined) return { kind: "absent" }
    const { request, phase } = agent.placedOn
    const hold = (await holds.of(sessionId)).find(({ clientToken, ending }) => clientToken === request && !ending)
    const found = hold?.machineId === undefined ? undefined : await ask(hold.machineId)
    if (!hold || !found) {
      log.info("the cloud machine of an earlier runtime is gone", { sessionId, machine: hold?.machineId, phase, losses: agent.losses, captureAgeMs: held && now() - held.atMs, commands: running.get(sessionId)?.length ?? 0 })
      tell(phase === "works" ? "lost" : phase, undefined, live.memory(request))
      if (hold) await holds.drop(hold)
      if (phase === "works" || phase === "lost") await countLoss()
      return { kind: "absent" }
    }
    live.add(request, { agent: await project.nameOf(sessionId), region: place.region, id: found.microvmId, startedAt: hold.requestedAtMs }, "working")
    const at = agent.placedOn.folders ?? folders
    const former = !isDeepStrictEqual(at, folders)
    const { connect } = former ? createMachineLauncher({ project: projectAt(project, at), sessionId, place, workTree: at.workTree, ends, signal: left.signal }) : launcher
    const machine = connect(hold, found, true, events)
    const previous = live.memory(request)
    if (previous) reports.set(machine, previous)
    log.info("cloud machine found again", { sessionId, machine: found.microvmId, state: found.state, former })
    await note({ phase: "works" })
    return { kind: "placed", placed: { machine, hold, work: workOn(machine), ...(former ? { formerSince: now() } : {}) } }
  }

  /** Reaches a machine again that rested. */
  const wake = async (placed: Placed): Promise<Stand> => {
    const { hold, machine } = placed
    if (hold.machineId !== undefined && await ask(hold.machineId)) {
      machine.wake()
      live.change(hold.clientToken, { activity: "working" })
      log.info("cloud machine resumed", { sessionId, machine: hold.machineId })
      await note({ phase: "works" })
      return { kind: "placed", placed }
    }
    log.info("cloud machine ended while its agent waited", { sessionId, machine: hold.machineId })
    machine.ended()
    await placed.work.stop()
    keepFrom(placed)
    settleMemory(placed, "rested")
    tell("rested")
    await holds.drop(hold)
    return { kind: "absent" }
  }

  /** Brings the agent a machine with its files. */
  const start = async (): Promise<Stand> => {
    if (unneeded.aborted) return { kind: "absent" }
    starting = true
    const again = state?.placedOn !== undefined
    const waiting = (throttled: boolean) => onWait(throttled ? "Waiting for AWS" : again ? "Replacing machine" : "Starting machine")
    waiting(false)
    const source = prepareAgentSource({ project, sessionId, workTree, save, resume: state === undefined ? undefined : { own, held } })
    try {
      const placed = await launcher.launch<Placed>({
        source, events, used: state?.placedOn?.request, signal: over.signal, onThrottled: waiting,
        async place(machine, hold, files, fresh) {
          await identify()
          const work = workOn(machine)
          const scratch = sessionScratchDir(resolveSessionDir(sessionId, project.stateDir))
          const notices: string[] = []
          if ((await machine.opened).state === "kept") {
            // The host waits for setup on every capture. Never repeat it on a machine that could have credentials.
            const { base, conflicts } = own().work
            const { value } = await machine.work.capture({ base, since: files.files.commit, conflicts }, unneeded)
            if (value.kind === "other-base") throw new Error("The cloud machine does not have the agent's files.")
            await machine.scratch.send(scratch, unneeded)
          } else {
            const { setupFailure } = await work.start(files, scratch, unneeded)
            const access = await project.access(place, fresh ? machine.installAccess : undefined, unneeded)
            if (access) notices.push(access)
            if (setupFailure !== undefined) notices.push(setupFailureText(setupFailure))
          }
          const { from } = await source
          running.clear()
          await save(() => ({ ...own(), placedOn: { request: hold.clientToken, from, phase: "works", folders, commands: {} } }))
          for (const text of notices) story.push({ refuses: false, text: () => text })
          return { machine, hold, work }
        },
      })
      live.accepted(place)
      live.change(placed.hold.clientToken, { activity: "working" })
      if (again) log.info("cloud machine replaced", { sessionId, machine: placed.hold.machineId, captureAgeMs: held && now() - held.atMs })
      return { kind: "placed", placed }
    } catch (error) {
      if (over.signal.aborted) return { kind: "absent" }
      throw error
    } finally {
      starting = false
      onWait(undefined)
    }
  }

  /** Takes the agent off a machine: `take` stops its files, and `then` decides what follows once the agent's story holds the
   *  change. */
  const takeOff = (take: () => Promise<void>, then: () => Promise<Stand>): Promise<void> => {
    for (const limit of limits) clearTimeout(limit)
    return turn(async () => {
      const taken = take()
      changed = taken.catch(() => {})
      await taken
      return await then()
    })
  }

  /** Settles once AWS ended the machine, or once the agent needs no other one, when the end goes on without it.
   *  @throws {AwsError} When AWS refuses the identity. */
  const end = async ({ hold, machine }: Placed): Promise<void> => {
    await ends.end(hold, "replaced")
    try { await awaitWithAbortSignal(ends.confirmed(hold, refusesIdentity), unneeded) } catch (error) {
      machine.close()
      if (unneeded.aborted) return
      throw error
    }
    // The commands end here only now, because until then they could still run.
    machine.ended()
  }

  /** Counts a machine that is gone while its agent worked, once, also when an exit comes before the next machine.
   *  @throws {Error} After the last loss that the agent can have. */
  const countLoss = async (): Promise<void> => {
    await save(() => afterLoss(own(), held))
    const count = own().losses
    if (count >= MOST_LOSSES) throw new Error(`The agent lost ${count} cloud machines without progress between them, so it gets no other one.`)
  }

  function onLoss(placed: Placed, loss: MachineLost | Error): void {
    const commands = new Map(running)
    const { hold, work } = placed
    const reason = loss instanceof MachineLost ? loss.reason : "refused"
    void takeOff(async () => {
      await work.stop()
      keepFrom(placed)
      log.warn("cloud machine lost", { sessionId, machine: hold.machineId, reason, losses: own().losses + 1, captureAgeMs: held && now() - held.atMs, commands: commands.get(sessionId)?.length ?? 0 })
      if (reason !== "replaced") {
        const memory = settleMemory(placed, "lost")
        if (reason !== "refused") tell("lost", commands, memory)
      }
    }, async () => {
      if (reason === "refused") throw loss
      if (reason === "replaced") throw new Error("Another runtime of Flywheel uses the cloud machine of this agent now.")
      if (reason === "ended") await holds.drop(hold)
      else await end(placed)
      await countLoss()
      return await start()
    })
  }

  /** Brings the files of a machine here, because another one replaces it as planned.
   *  @throws {Error} With `moved`, for files that did not get here, because that machine can go on and keep them. */
  const takeFiles = async (placed: Placed, cause: "limit" | "moved"): Promise<void> => {
    const commands = new Map(running)
    const brought = await awaitWithAbortSignal(placed.work.bring(), left.signal).catch(() => undefined)
    if (cause === "moved" && brought?.failure) throw brought.failure
    if (left.signal.aborted) placed.machine.close()
    await placed.work.stop()
    // The machine stays for the next runtime, which replaces it.
    left.signal.throwIfAborted()
    keepFrom(placed)
    const { captured: whole = false, lost = [] } = brought ?? {}
    log.info("cloud machine gives its files to another one", { sessionId, machine: placed.hold.machineId, cause, whole, scratchLost: lost.length, commands: commands.get(sessionId)?.length ?? 0 })
    const phase = whole ? cause : "lost"
    tell(phase, commands, settleMemory(placed, cause))
    if (lost.length > 0) story.push({ refuses: false, text: () => ["[These scratch files were only on the earlier machine and are lost:", ...lost].join("\n") + "]" })
    await note({ phase })
  }

  const replace = async (placed: Placed): Promise<Stand> => {
    await end(placed)
    return await start()
  }

  /** Replaces a machine shortly before AWS ends it for its age (PI-CLOUD-016). */
  const renew = (placed: Placed): void => { void takeOff(async () => { await takeFiles(placed, "limit") }, async () => await replace(placed)) }

  /** Replaces a machine with the former paths of the project, once no command runs there and it gave all its files.
   *  @throws {MachineChanged} Before that. The machine then goes on as it is, and the next call tries again. */
  const leaveFormer = async (placed: Placed, signal: AbortSignal | undefined): Promise<void> => {
    // Another call can have begun it meanwhile.
    if (stand.kind !== "placed" || stand.placed !== placed) return
    countCommands(placed)
    const commands = stayingFor(running, (id) => members.has(id), now() - (placed.formerSince ?? 0))
    if (commands.length > 0) throw new MachineChanged(formerCommandsText(commands))
    let failure: { readonly error: unknown } | undefined
    await awaitWithAbortSignal(takeOff(async () => {
      await takeFiles(placed, "moved").catch((error: unknown) => {
        if (left.signal.aborted) throw error
        failure = { error }
      })
    }, async () => failure ? { kind: "placed", placed } : await replace(placed)), signal)
    // A loss of the machine is the reason of a failure too, and then another machine comes by itself.
    if (failure && !losses.has(placed.machine)) throw new MachineChanged(formerFilesText(errorMessage(failure.error)))
  }

  function watchLimit({ hold }: Placed): void {
    limits = [RENEW_MS, FORCED_RENEW_MS].map((age) => {
      const limit = setTimeout(settle, Math.max(0, hold.requestedAtMs + age - now()))
      limit.unref()
      return limit
    })
  }

  /** Records the commands that run now, and acts on what nothing in progress holds back any more: the rest of a paused
   *  agent's machine, and its renewal. */
  function settle(): void {
    if (stand.kind !== "placed" || left.signal.aborted) return
    const { placed } = stand
    const runs = commandsRun()
    placed.work.commandRuns(runs)
    countCommands(placed)
    const rests = paused && calls === 0 && [...members.keys()].every((id) => id === sessionId)
    void note({ commands: Object.fromEntries([...running].filter(([, commands]) => commands.length > 0)), ...(rests ? { phase: "rested" } : {}) })
    const age = now() - placed.hold.requestedAtMs
    if (rests) {
      stand = { kind: "resting", placed }
      placed.work.commandRuns(false)
      placed.machine.rest()
      live.change(placed.hold.clientToken, { activity: "resting" })
      log.info("cloud machine rests, so that AWS suspends it", { sessionId, machine: placed.hold.machineId })
    } else if (age >= FORCED_RENEW_MS || (age >= RENEW_MS && calls === 0 && !runs)) renew(placed)
  }

  /** The machine that has the files now, or undefined when none does. Starts none. */
  const reach = async (signal?: AbortSignal): Promise<Placed | undefined> => {
    for (;;) {
      signal?.throwIfAborted()
      switch (stand.kind) {
        case "failed": case "absent": return undefined
        case "placed": return stand.placed
        case "unseen": void turn(find); break
        case "resting": { const { placed } = stand; void turn(() => wake(placed)); break }
        case "busy": await awaitWithAbortSignal(stand.done, signal)
      }
    }
  }

  const use = async (signal?: AbortSignal): Promise<Placed> => {
    for (;;) {
      const placed = await reach(signal)
      if (placed?.formerSince !== undefined) await leaveFormer(placed, signal)
      else if (placed) return placed
      else if (stand.kind === "failed") throw stand.error
      else if (unneeded.aborted) throw new Error("The agent does not use a cloud machine any more.")
      else if (stand.kind === "absent") void turn(start)
    }
  }

  const workspace = async (signal?: AbortSignal): Promise<Placed> => {
    const placed = await use(signal)
    if (input.chat) {
      const notify = (text: string): void => { story.push({ refuses: false, text: () => text }) }
      const conflicts = await placed.work.refresh(landings.refresh, notify)
      if (conflicts.length) notify(`Resolve conflicts with newer project changes in: ${conflicts.join(", ")}`)
      signal?.throwIfAborted()
    }
    return placed
  }

  /** Keeps the machine awake and in place while `act` needs it. */
  const holding = async <T>(act: () => Promise<T>): Promise<T> => {
    calls += 1
    try { return await act() } finally {
      calls -= 1
      settle()
    }
  }

  const join = async ({ machine }: Placed, id: string, registry: BackgroundWorkRegistry): Promise<MachineSession> => {
    let member = members.get(id)
    if (member && member.registry !== registry) {
      // A later run of the session took over from one that a Cancel still ends.
      member.unobserve()
      if (member.on?.machine === machine) await member.on.session.end()
      member = undefined
    }
    if (!member) {
      member = { registry, unobserve: registry.observeWorkChanges(settle) }
      members.set(id, member)
      if (!known.has(id)) known.set(id, story.length)
    }
    if (member.on?.machine !== machine) {
      const on = { machine, session: machine.session({ sessionId: id, registry, writer: project.writerOf(id), reader: project.reader }), complete: false }
      member.on = on
      void on.session.takenOver.catch(() => {}).then(() => {
        on.complete = true
        settle()
      })
    }
    return member.on.session
  }

  const landingsHere = createOrderedLane()
  /** Lands what this computer holds, because no machine can. A release waits for it. */
  const landHere = (): Promise<Landed> => landingsHere.run(async () => {
    left.signal.throwIfAborted()
    await identify()
    const { work } = held ?? {}
    const landed = await landHeld(landings, held, target())
    if (landed.kind === "landed" && work !== undefined) {
      await save(() => ({ ...own(), work: firstWorkState(work) }))
      await states.dropCapture(sessionId)
      held = undefined
    }
    return landed
  })

  const kept: AgentMachine["kept"] = () => {
    const newest = placedNow()?.work.newest ?? held
    return newest ? { files: newest.changed, kept: states.fileOf(sessionId) } : { files: [] }
  }

  const forget = async (id: string, continued: string | undefined): Promise<void> => {
    await states.drop(id)
    await landings.release(workTree, id)
    if (continued !== undefined) await forget(continued, (await states.read(continued))?.continues)
  }

  const begin = (): void => { void use(left.signal).catch(() => {}) }

  return {
    workTree,
    begin,
    get failure() { return stand.kind === "failed" ? stand.error : undefined },
    inspect: async (question) => await holding(async () => await question((await workspace()).machine)),
    news,
    call: (id, registry, { writes = false, runs = false, signal, attribution }, act) => holding(async () => {
      if (runs) commandCalls += 1
      if (attribution) credit = attribution
      let placed: Placed | undefined
      try {
        placed = await workspace(signal)
        const session = await join(placed, id, registry)
        if (runs) settle()
        return await act(session)
      } catch (error) {
        if (signal?.aborted) throw error
        const loss = placed && losses.get(placed.machine) || error
        if (placed && loss instanceof MachineLost) {
          await changed
          throw new MachineChanged(news(id) ?? loss.message)
        }
        throw loss
      } finally {
        if (runs) commandCalls -= 1
        if (writes) placed?.work.wrote()
      }
    }),
    continues: (id, registry, signal) => holding(async () => {
      if (id === sessionId && paused) {
        paused = false
        begin()
      }
      if (!known.has(id)) known.set(id, 0)
      const placed = await reach(signal)
      if (!placed) return
      const { takenOver } = await join(placed, id, registry)
      await awaitWithAbortSignal(takenOver, signal).catch((error: unknown) => { if (!(error instanceof MachineLost)) throw error })
    }),
    leaves(id) {
      // The run can end before the child came back to the machine.
      running.delete(id)
      const member = members.get(id)
      if (!member) return
      members.delete(id)
      member.unobserve()
      if (member.on && member.on.machine === placedNow()?.machine) void member.on.session.end().catch((error: unknown) => { log.info("the commands of a child could not be ended on its cloud machine", { sessionId: id, error: errorMessage(error) }) })
      settle()
    },
    async leftBehind(signal) {
      if (stand.kind !== "placed") return undefined
      return await stand.placed.work.leftBehind(signal).catch((error: unknown) => {
        // The landing that follows tells of the loss.
        if (error instanceof MachineLost) return undefined
        throw error
      })
    },
    async land(purpose, signal) {
      if (purpose === "pause") paused = true
      const agentCanAct = purpose === "handoff" || purpose === "child"
      const refusal = (): Landed | undefined => {
        const unread = agentCanAct && story.slice(known.get(sessionId)).some(({ refuses }) => refuses) ? news(sessionId) : undefined
        return unread === undefined ? undefined : { kind: "refused", text: unread }
      }
      if (purpose === "end") over.abort()
      const refused = refusal()
      if (refused) return refused
      // A machine that is on its way brings no change, unless it gets the changes of an earlier one.
      if (starting && held === undefined && purpose !== "end") return { kind: "landed" }
      return await holding(async (): Promise<Landed> => {
        let placed = await reach(signal)
        // The agent can only resolve a conflict on a machine.
        if (!placed && held && stand.kind === "absent" && agentCanAct) placed = await use(signal).catch((error: unknown) => {
          if (signal?.aborted) throw error
          return undefined
        })
        // The wait can go through a loss.
        const late = stand.kind === "failed" ? undefined : refusal()
        if (late) return late
        if (placed) return await placed.work.land(purpose, signal)
        if (state === undefined && stand.kind !== "failed") return { kind: "landed" }
        const landed = await landHere()
        if (stand.kind !== "failed" || !agentCanAct || landed.kind === "unlanded") return landed
        return { kind: "unlanded", work: { reason: `${stand.error.message} The project has the changes that Flywheel copied before, and lacks each later one`, files: [] } }
      }).catch(async (error: unknown): Promise<Landed> => {
        if (signal?.aborted || !(error instanceof MachineLost)) throw error
        await changed
        if (purpose === "end") {
          if (stand.kind === "busy") await awaitWithAbortSignal(stand.done, signal)
          return await landHere()
        }
        return refusal() ?? { kind: "unlanded", work: { reason: error.message, ...kept() } }
      })
    },
    kept,
    async release(cause) {
      for (const limit of limits) clearTimeout(limit)
      left.abort()
      if (stand.kind === "busy") await stand.done
      const placed = placedNow()
      // The commands go on for the next runtime, and so does the machine.
      if (cause !== "settled") placed?.machine.close()
      await placed?.work.stop()
      for (const { unobserve } of members.values()) unobserve()
      await landingsHere.settled()
      if (placed && cause === "paused") await note({ phase: "rested" })
      await saves.settled()
      if (cause !== "settled") {
        if (placed) live.change(placed.hold.clientToken, { activity: "resting" })
        return
      }
      for (const hold of await holds.of(sessionId)) await ends.end(hold, "settled")
      placed?.machine.close()
      if (placed) settleMemory(placed, "settled")
      if (state === undefined) return
      const { placedOn: _placedOn, ...agent } = state
      if (resumePoint(agent.work, placed?.work.newest ?? held ?? await states.capture(sessionId)).held) await states.write(sessionId, { ...agent, work: nextAttempt(agent.work), losses: 0, settled: true })
      else await forget(sessionId, agent.continues)
    },
  }
}
