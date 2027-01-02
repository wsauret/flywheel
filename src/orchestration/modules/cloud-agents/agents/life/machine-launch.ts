/** Brings an agent a machine that has its files: the request, the connection, the tool host of this build, and the files. */

import type { ServedProject } from "../../../../module-contract/module-execution-environments.js"
import { randomUUID } from "node:crypto"
import { Log } from "../../../../../infra/diagnostics/log.js"
import type { ProjectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import { awaitWithAbortSignal } from "../../../../../infra/timing/abort.js"
import type { AsyncEventStateReadSurface } from "../../../../../infra/substrate/store/event-store-types.js"
import type { SessionFactWriter } from "../../../../session/persistence/session-fact-writer.js"
import type { AwsClient } from "../../aws/aws-client.js"
import { isRefusal, type AwsError } from "../../aws/aws-error.js"
import type { MachineMemory } from "../../../../../protocol/modules/cloud-agents.js"
import type { CloudPlace } from "../../aws/identity/identity-store.js"
import { getMachine, hasEnded, type RunningMachine } from "../../aws/machines.js"
import type { ShareOptions, SharedFile } from "../../aws/shared-file.js"
import type { MachineConnectionInput, MachineLost } from "../../connection/machine-connection.js"
import { openMachine, type Machine, type MachineInput } from "../../connection/machine.js"
import type { ToolHostBundle } from "../../connection/tool-host-bundle.js"
import type { ConflictTurns } from "../../landing/conflict-turns.js"
import type { WorkLandings } from "../../landing/work-landings.js"
import type { MachineStart } from "../files/machine-start.js"
import { firstWorkState, type HeldCapture } from "../files/machine-work.js"
import type { LiveRecorder } from "../live/live-recorder.js"
import { resumePoint, type AgentState, type AgentStates } from "./agent-state.js"
import type { MachineEnds } from "./machine-ends.js"
import type { MachineHold, MachineHolds } from "./machine-holds.js"
import { endsInTime, MachineNotStarted, refusesIdentity, requestMachine } from "./request-machine.js"
import type { createSharedToolHost } from "./shared-tool-host.js"
import { createStartSource, type ServingImage, type StartGroups, type StartSource } from "./start-groups.js"

const log = Log.create({ service: "cloud-agents" })

/** How long a machine can stay silent after AWS first said that it runs, until it is ended. While AWS does not answer, no
 *  time counts, because then the network of this computer can be the cause of the silence. */
const SILENT_MS = 2 * 60_000

/** What the agents of one project share. */
export interface MachineProject {
  readonly repositoryObservers?: ServedProject["repositoryObservers"]
  readonly projectRoot: string
  readonly stateDir: ProjectStateDir
  readonly landings: WorkLandings
  readonly turns: ConflictTurns
  readonly groups: StartGroups
  readonly holds: MachineHolds
  readonly ends: MachineEnds
  readonly states: AgentStates
  readonly live: LiveRecorder
  readonly reader: AsyncEventStateReadSurface
  awsOf(place: CloudPlace): AwsClient
  /** Resolves the project access of a new machine. Returns only guidance for the agent. */
  access(place: CloudPlace, install: Machine["installAccess"], signal: AbortSignal): Promise<string | undefined>
  /** The image that serves now. Undefined when the project has none any more. */
  imageOf(place: CloudPlace): ServingImage | undefined
  share(image: ServingImage, file: Blob, waiting?: Omit<ShareOptions, "sleep">): Promise<SharedFile>
  /** The tool host of this build. */
  bundle(): Promise<ToolHostBundle>
  /** Its address for a machine of `image`, until the caller disposes of it. */
  sharedToolHost: ReturnType<typeof createSharedToolHost>
  skillPackages(): readonly string[]
  /** Where and with what a socket to the machine opens. */
  addressOf(aws: AwsClient, machine: RunningMachine): MachineConnectionInput["address"]
  /** The name of a session, for a person. */
  nameOf(sessionId: string): Promise<string>
  conversationOf(sessionId: string): Promise<string | undefined>
  /** A writer that lives as long as the project, for what a machine tells while no run of the session has one. */
  writerOf(sessionId: string): SessionFactWriter
  /** Judges the image by what a launch in `workTree` had to bring to it (PI-CLOUD-003). */
  judge(image: ServingImage, start: MachineStart, workTree: string): void
  /** AWS does not have the image any more. */
  imageGone(): void
  readonly connection?: Pick<MachineInput, "openSocket" | "timings"> | undefined
  /** `SILENT_MS`, for a test. */
  readonly silentMs?: number
  readonly sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined
  readonly now: () => number
}

/** What an agent hears of its machine, also before the machine opened. */
export interface MachineEvents {
  readonly memory: (report: MachineMemory, machine: Machine) => void
  readonly lost: (loss: MachineLost, machine: Machine) => void
  /** No socket to the machine can open, because AWS refuses the identity of this computer. */
  readonly refused: (error: AwsError, machine: Machine) => void
}

interface AgentSource extends StartSource {
  readonly from: readonly string[]
}

/** Prepare the files for a launch. A new agent shares a directory reading. A replacement restores the last capture.
 *  Rejects on capture or restore failure, releasing any share acquired before the failure. */
export async function prepareAgentSource({ project, workTree, sessionId, save, resume }: {
  readonly project: MachineProject
  readonly workTree: string
  readonly sessionId: string
  readonly save: (change: () => AgentState) => Promise<void>
  readonly resume: { readonly own: () => AgentState; readonly held: HeldCapture | undefined } | undefined
}): Promise<AgentSource> {
  if (!resume) {
    const { capture, start, release } = await project.groups.join(workTree, sessionId)
    try {
      const { directory, commit, ignoreRules, checkout, submodules } = capture
      if (submodules.length > 0) throw new Error(`Cloud agents cannot work in a project with Git submodules: ${submodules.join(", ")}`)
      await save(() => ({ start: { directory, commit, ignoreRules, checkout }, work: firstWorkState(commit), losses: 0 }))
      let judged = false
      return { release, from: [commit], start: async (image, onWait) => {
        const prepared = await start(image, onWait)
        if (!judged) project.judge(image, prepared, workTree)
        judged = true
        return prepared
      } }
    } catch (error) {
      await release()
      throw error
    }
  }

  const { landings, now } = project
  const { own, held } = resume
  const { start, work: before } = own()
  const { work } = resumePoint(before, held)
  const files = held?.work ?? work.base
  const commit = files === start.commit ? files
    : await landings.restore({ directory: workTree, agent: sessionId, base: work.base, work: files, ...(held ? { pack: held.pack } : {}) }, start.commit)
  await save(() => {
    const { settled: _settled, ...agent } = own()
    return { ...agent, work }
  })
  return { ...createStartSource({ landings, capture: start, commit, share: project.share, now }), from: [files, commit] }
}

export interface MachineLauncher {
  /** `met`: an earlier runtime reached the machine. */
  connect(hold: MachineHold, running: RunningMachine, met: boolean, events: MachineEvents): Machine
  /** Requests a machine, while `source` prepares what its image lacks, and settles with what `place` makes of the open
   *  machine. A start that fails gets one replacement. It releases the source. `used`: the request of the machine that had
   *  the agent's files. */
  launch<Placed>(input: {
    readonly source: Promise<StartSource>
    readonly place: (machine: Machine, hold: MachineHold, start: MachineStart, fresh: boolean) => Promise<Placed>
    readonly events: MachineEvents
    readonly used: string | undefined
    readonly onAwsWait: (waits: boolean) => void
    readonly signal: AbortSignal
  }): Promise<Placed>
}

export function createMachineLauncher({ project, sessionId, place: at, workTree, ends, signal }: {
  readonly project: MachineProject
  readonly sessionId: string
  readonly place: CloudPlace
  readonly workTree: string
  readonly ends: Pick<MachineEnds, "end" | "confirmed">
  readonly signal: AbortSignal
}): MachineLauncher {
  const { holds, live } = project
  const aws = project.awsOf(at)

  const connect: MachineLauncher["connect"] = (hold, running, met, { lost, refused, memory }) => {
    const { microvmId } = running
    /** The silence so far when AWS first said that the machine runs. */
    let answered: number | undefined
    const address = project.addressOf(aws, running)
    const failed = (error: unknown): never => {
      answered = undefined
      if (refusesIdentity(error)) refused(error, machine)
      throw error
    }
    const machine: Machine = openMachine({
      ...project.connection,
      machine: microvmId, met,
      // A name serves one connection, because the tool host refuses a runtime that another one replaced.
      runtime: randomUUID(),
      projectRoot: project.projectRoot, stateDir: project.stateDir, workTree, skillPackages: project.skillPackages(),
      address: async () => await address().catch(failed),
      async lives(silentMs) {
        const found = await getMachine(aws, microvmId).catch(failed)
        if (found === undefined || hasEnded(found)) return false
        // A shorter silence than before is another one.
        if (answered === undefined || silentMs < answered) answered = silentMs
        if (found.state !== "RUNNING" || silentMs - answered < (project.silentMs ?? SILENT_MS)) return true
        log.warn("cloud machine runs and does not answer, so it ends", { sessionId, machine: microvmId, silentMs })
        await ends.end(hold, "silent")
        await ends.confirmed(hold, refusesIdentity).catch(failed)
        return signal.aborted
      },
      onMemory(report) {
        live.change(hold.clientToken, { memory: report })
        memory(report, machine)
      },
      lost: (loss) => { lost(loss, machine) },
    })
    return machine
  }

  /** The request without an answer that a crash left, which is repeated. It settles once each other machine of the agent
   *  ended, also one whose end an earlier use of the agent left under way (ARCH-RUNTIME-099). */
  async function openRequest(image: ServingImage, used: string | undefined, stop: AbortSignal, onAwsWait: (waits: boolean) => void): Promise<MachineHold | undefined> {
    const all = await holds.of(sessionId)
    const repeated = all.find(({ imageArn, imageVersion, clientToken, ending }) => !ending && imageArn === image.arn && imageVersion === image.version && clientToken !== used)
    await Promise.all(all.filter((hold) => hold !== repeated).map(async (hold) => {
      await ends.end(hold, "replaced")
      if (!await endsInTime({ ends, sessionId, signal: stop, onAwsWait }, hold)) throw new MachineNotStarted(new Error("AWS did not end the agent's earlier machine."))
    }))
    return repeated
  }

  return {
    connect,
    async launch({ source, place, events, used, onAwsWait, signal: left }) {
      const begun = performance.now()
      const times: { [step: string]: number } = {}
      const step = (name: string): void => { times[name] ??= Math.round(performance.now() - begun) }
      // The request goes on while the files are read. A failure of the files ends it, and so does a refused identity, without
      // which the machine cannot be reached again.
      const failure = new AbortController()
      const stop = AbortSignal.any([signal, left, failure.signal])
      let token = ""
      /** The machine that the launch reached last. */
      let reached: Machine | undefined
      const awsWaits = (waits: boolean): void => {
        if (stop.aborted) return
        live.change(token, { detail: waits ? "Waiting for AWS" : undefined })
        onAwsWait(waits)
      }
      try {
        const image = project.imageOf(at)
        if (image === undefined) throw new Error("The project has no machine image any more. Set up cloud agents again.")
        source.then(async ({ start }) => { await start(image, awsWaits) }).then(() => { step("filesReady") }, (error: unknown) => { failure.abort(error) })
        const agent = await project.nameOf(sessionId)
        const held = await openRequest(image, used, stop, awsWaits)
        const show = ({ clientToken, machineId, requestedAtMs }: MachineHold): void => {
          token = clientToken
          live.add(clientToken, { agent, region: at.region, id: machineId, startedAt: requestedAtMs }, "starting")
        }
        if (held) show(held)
        /** The hold that names a machine, which the connection of that machine ends when it stays silent. */
        let named: MachineHold | undefined
        let placed: { readonly value: Awaited<ReturnType<typeof place>> } | undefined
        const { hold } = await requestMachine<Machine>({
          aws, sessionId, image, ends, held, signal: stop, leaving: signal, ...(project.sleep ? { sleep: project.sleep } : {}),
          onAwsWait: awsWaits,
          holds: {
            async write(request) {
              const written = await holds.write(request)
              show(written)
              return written
            },
            async name(request, id) {
              step("answered")
              named = await holds.name(request, id)
              return named
            },
            drop: holds.drop,
          },
          async open(running, opening) {
            if (named === undefined) throw new Error("The machine has no hold.")
            const machine = connect(named, running, false, { ...events, refused(error, refusing) {
              failure.abort(error)
              events.refused(error, refusing)
            } })
            reached = machine
            try {
              const { build, state } = await awaitWithAbortSignal(machine.opened, opening)
              step("opened")
              // A prior runtime can have sent the files before it recorded placement.
              if (state === "kept") return machine
              const bundle = await project.bundle()
              if (build !== bundle.digest) {
                await using shared = await project.sharedToolHost(image)
                await awaitWithAbortSignal(machine.replaceToolHost(shared.address, bundle), opening)
                step("toolHost")
              }
              return machine
            } catch (error) {
              machine.close()
              throw error
            }
          },
          async prepare({ hold: request, opened: machine }) {
            try {
              // A request without a machine id never reached the socket: naming precedes opening.
              const fresh = held?.machineId === undefined || request.clientToken !== held.clientToken
              placed = { value: await place(machine, request, await (await source).start(image, awsWaits), fresh) }
              step("files")
            } catch (error) {
              machine.close()
              throw error
            }
          },
        })
        if (placed === undefined) throw new Error("The machine opened without its files.")
        log.info("cloud machine ready", { sessionId, machine: hold.machineId, repeated: held !== undefined, ...times })
        return placed.value
      } catch (error) {
        // An abort ends the launch at once, while the machine can still be getting its files.
        reached?.close()
        if (isRefusal(error instanceof Error && error.cause !== undefined ? error.cause : error, "ResourceNotFoundException")) project.imageGone()
        throw failure.signal.aborted ? failure.signal.reason : error
      } finally {
        await source.then(({ release }) => release(), () => {})
      }
    },
  }
}
