/** The cloud machines of one project's agents, in the one runtime that serves the project (ARCH-RUNTIME-101, 102). */

import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { processLoginShellPath } from "../../../../infra/environment/login-shell-path.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { unlandedText } from "../../../../infra/substrate/file-mutations/unlanded-work.js"
import { abortableSleep, awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import type { ExecutionEnvironmentLaunch, ServedProject } from "../../../module-contract/module-execution-environments.js"
import { holdQueuedBackgroundNotification } from "../../../session/conversation/queued-background-notifications.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { sessionDisplayName } from "../../../session/metadata/schemas.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../session/persistence/session-fact-writer.js"
import { bucketName } from "../account/account-objects.js"
import { createAwsCli } from "../aws/aws-cli.js"
import type { AwsClient } from "../aws/aws-client.js"
import { createAwsClient } from "../aws/aws-client.js"
import { createCloudIdentityCredentials } from "../aws/identity/identity-credentials.js"
import { createCloudIdentityStore, type CloudPlace } from "../aws/identity/identity-store.js"
import { sweepMachines } from "../aws/machines.js"
import { shareFile } from "../aws/shared-file.js"
import { cloudAgentsProject } from "../config.js"
import { toolHostBundle, type ToolHostBundle } from "../connection/tool-host-bundle.js"
import { createAccessStore } from "../control/access-store.js"
import { recipeOf } from "../image/image-archive.js"
import { createImageStore } from "../image/image-store.js"
import { refreshReasons } from "../image/refresh-rule.js"
import { createConflictTurns } from "../landing/conflict-turns.js"
import { createWorkLandings } from "../landing/work-landings.js"
import { createChatEnvironment, type ChatWorkspace, type MachineLease } from "./chat-machine.js"
import { createCloudEnvironment } from "./cloud-environment.js"
import { createDirectoryNames } from "./directory-names.js"
import { readEndedAgent, type EndedAgent } from "./ended-agents.js"
import { createAgentMachine } from "./life/agent-machine.js"
import { createAgentStates, privateGitFolder, resumePoint, type AgentState } from "./life/agent-state.js"
import { createMachineEnds } from "./life/machine-ends.js"
import { createMachineHolds, runHeld, type HoldOwner, type MachineHold } from "./life/machine-holds.js"
import { machineAddress } from "./life/machine-address.js"
import type { MachineProject } from "./life/machine-launch.js"
import { refusesIdentity } from "./life/request-machine.js"
import { createSharedToolHost } from "./life/shared-tool-host.js"
import { createStartGroups } from "./life/start-groups.js"
import { createLiveRecorder } from "./live/live-recorder.js"
import { createLiveStore } from "./live/live-store.js"
import { createProjectAccess } from "./project-access.js"
import { placeOf, recordedPlace, servingImage, type AgentPlace } from "./placement.js"

const log = Log.create({ service: "cloud-agents" })

/** The wait before AWS is asked again for the machines that nobody holds, after a question that failed. */
const SWEEP_AGAIN_MS = 60_000
/** The wait for an answer to a request that a start in this runtime made a moment ago. */
const UNRESOLVED_MS = 10_000
/** How long an exit waits for ends that AWS did not confirm. The next runtime finishes them. */
const LEAVE_MS = 5_000
/** The longest that work of an agent that ended while no runtime ran can take to land. */
const LAND_MS = 10 * 60_000

/** What a test gives in place of AWS, the network, and the clock. */
export interface ProjectAgentsPorts extends Pick<MachineProject, "connection" | "sleep"> {
  readonly aws?: (place: CloudPlace) => AwsClient
  readonly bundle?: () => Promise<ToolHostBundle>
  readonly now?: () => number
}

export interface ProjectAgents {
  /** Only a state of this installation can resume a chat's earlier placement. */
  hasWorkspace(sessionId: string): Promise<boolean>
  /** Opens the environment of an agent whose place is a cloud machine. Undefined when a launch only `settles` work and none
   *  is left. */
  open(launch: ExecutionEnvironmentLaunch, place: AgentPlace): Promise<ChatWorkspace | undefined>
  /** Leaves every machine to the next runtime. */
  dispose(): Promise<void>
}

/** The use of an agent by one run of it, or by the runtime that lands what an ended one left. */
interface AgentUse extends MachineLease {
  /** Settles after the release. */
  readonly released: Promise<void>
}

export function createProjectAgents(served: ServedProject, lane: ServeLane, { aws, bundle, connection, sleep = abortableSleep, now = Date.now }: ProjectAgentsPorts = {}, rootIdentity?: string | null): ProjectAgents {
  const { addressName, directories: { projectRoot, stateDir, userDataRoot }, projectionReader: reader, eventWriter } = served
  const leaving = new AbortController()
  const { signal } = leaving
  const run = ownedCommandRunner(served.launcher)
  const access = createAccessStore(userDataRoot, lane)
  const images = createImageStore(userDataRoot, lane)
  const identities = createCloudIdentityStore(userDataRoot, lane)
  const recorder = createLiveRecorder({ store: createLiveStore(userDataRoot, lane), addressName, now })

  const clients = new Map<string, AwsClient>()
  const awsOf = (place: CloudPlace): AwsClient => {
    const key = `${place.account}/${place.region}`
    const known = clients.get(key) ?? aws?.(place) ?? createAwsClient({ region: place.region, signal, credentials: createCloudIdentityCredentials({ place, identity: () => identities.read(place), signal }) })
    clients.set(key, known)
    return known
  }

  const owner: HoldOwner = { get installation() { return images.installation() }, lane, projectRoot: addressName }
  const names = createDirectoryNames({ root: projectRoot, data: stateDir }, addressName)
  const cells = createMachineHolds({ reader, writer: eventWriter, now, owner })
  /** The holds, whose changes the clients see too. */
  const holds: typeof cells = {
    ...cells,
    async name(hold, id) {
      recorder.change(hold.clientToken, { id })
      return await cells.name(hold, id)
    },
    async ending(hold) {
      recorder.change(hold.clientToken, { activity: "ending" })
      return await cells.ending(hold)
    },
    async drop(hold) {
      await cells.drop(hold)
      recorder.ended(hold.clientToken)
    },
  }
  const states = createAgentStates({ owner, names, stateDir, reader, writer: eventWriter })
  const environmentFiles = (): readonly string[] => cloudAgentsProject(served.config, addressName)?.environment_files ?? []
  const landings = createWorkLandings({ stateRoot: privateGitFolder(stateDir), run, nameOf: names.nameOf, allowsEnvironmentFile: (path) => environmentFiles().includes(path) })
  const ends = createMachineEnds({ awsOf: ({ imageArn }) => awsOf(placeOf(imageArn)), holds, signal, sleep })
  const share: MachineProject["share"] = async ({ arn }, file) => {
    const place = placeOf(arn)
    return await shareFile(awsOf(place), bucketName(place.account, place.region), file)
  }
  const bundleOf = bundle ?? (() => toolHostBundle(run))
  const writers = new Map<string, SessionFactWriter>()

  const project: MachineProject = {
    projectRoot, stateDir, landings, turns: createConflictTurns(), holds, ends, states, reader, awsOf, imageOf: (place) => servingImage(images.images(), addressName, place), share, now, sleep, connection,
    access: createProjectAccess({
      projectRoot, userDataRoot, destination: () => cloudAgentsProject(served.config, addressName),
      read: (_root, place) => access.read(addressName, place),
      cli: createAwsCli({ run, loginShellPath: processLoginShellPath.current }),
    }, rootIdentity),
    groups: createStartGroups({ landings, share, now }),
    live: { ...recorder, get refusal() { return recorder.refusal }, refused(place, message) {
      recorder.refused(place, message)
      void sweep()
    } },
    bundle: bundleOf, sharedToolHost: createSharedToolHost({ bundle: bundleOf, share, now }),
    skillPackages: served.skillPackages,
    addressOf: machineAddress,
    async nameOf(sessionId) {
      const session = await readSessionMetadata(reader, sessionId)
      return session ? sessionDisplayName({ id: sessionId, session }) : sessionId
    },
    conversationOf: async (sessionId) => (await readSessionMetadata(reader, sessionId))?.conversationId,
    writerOf(sessionId) {
      const writer = writers.get(sessionId) ?? createSessionFactWriter({ sessionId, writer: eventWriter })
      writers.set(sessionId, writer)
      return writer
    },
    judge(image, { setup }, workTree) {
      void bundleOf().then((toolHost) => {
        // Another work tree can stand on another branch, which says nothing about the image of the project.
        const own = workTree === projectRoot ? setup : image.inputs
        const reasons = refreshReasons(image.inputs, { ...own, recipe: recipeOf(toolHost) })
        if (reasons.length === 0) return
        log.info("the machine image does not fit the project any more", { reasons })
        recorder.outdated(reasons)
      }).catch((error: unknown) => { log.warn("the machine image could not be judged", { error: errorMessage(error) }) })
    },
    imageGone() {
      log.warn("aws does not have the machine image any more")
      recorder.outdated(["missing"])
    },
  }

  const inUse = new Map<string, AgentUse>()
  /** One use of an agent at a time, from its beginning to its release, because a Resume can overtake the end of the run
   *  before it. */
  const turns = createKeyedLanes()
  const claim = (sessionId: string, take: () => Promise<AgentUse | undefined>): Promise<AgentUse | undefined> => {
    const { promise, resolve, reject } = Promise.withResolvers<AgentUse | undefined>()
    void turns.run(sessionId, async () => {
      const use = await take()
      resolve(use)
      await use?.released
    }).catch(reject)
    return promise
  }

  /** The kept work of the attempt that this agent replaces, as the agent's own (ARCH-SESSIONS-059). */
  const takeOver = async (sessionId: string, earlier: string, workTree: string): Promise<AgentState | undefined> => {
    const kept = await turns.run(earlier, async () => await states.read(earlier))
    const { work, held } = kept?.settled ? resumePoint(kept.work, await states.capture(earlier)) : {}
    if (!kept || !work || !held || kept.start.directory !== workTree) return undefined
    const state: AgentState = { start: kept.start, work, losses: 0, settled: true, continues: earlier }
    await states.keep(sessionId, workTree, held)
    await states.write(sessionId, state)
    log.info("an agent continues the changes of an earlier attempt that did not land", { sessionId, earlier })
    return state
  }

  /** Begins the use of an agent. `over`: its run ended, so its work only lands. Undefined when none is left. */
  const begin = async (sessionId: string, place: AgentPlace, { over, replaced, onWait, chat }: { readonly chat?: boolean; readonly over: boolean; readonly replaced?: () => Promise<string | undefined>; readonly onWait: ExecutionEnvironmentLaunch["onWait"] }): Promise<AgentUse | undefined> => {
    let state = await states.read(sessionId)
    if (over && (state === undefined || state.settled)) return undefined
    if (!state && !project.imageOf(place)) throw new Error("The project has no usable machine image. Open Cloud agents to check setup and retry.")
    const earlier = state === undefined ? await replaced?.() : undefined
    if (earlier !== undefined) state = await takeOver(sessionId, earlier, place.workTree)
    const agent = createAgentMachine({ project, sessionId, place, workTree: place.workTree, state, over, onWait, ...(chat ? { chat } : {}) })
    const { promise: released, resolve } = Promise.withResolvers<void>()
    let first = true
    const use: AgentUse = { agent, released, release(cause) {
      if (first) {
        first = false
        void agent.release(cause).catch((error: unknown) => { log.warn("the end of an agent's use of its cloud machine failed", { sessionId, cause, error: errorMessage(error) }) }).then(() => {
          inUse.delete(sessionId)
          writers.get(sessionId)?.dispose()
          writers.delete(sessionId)
          resolve()
        })
      }
      return released
    } }
    inUse.set(sessionId, use)
    return use
  }

  /** Lands what an agent left that ended while no runtime could land it, and tells its parent of what does not land. */
  const settleEnded = async (sessionId: string, { name, parent }: EndedAgent, held: readonly MachineHold[]): Promise<void> => {
    const use = await claim(sessionId, async () => {
      const place = await recordedPlace(reader, sessionId)
      const left = place && await begin(sessionId, place, { over: true, onWait: () => {} })
      if (!left) for (const hold of held) await ends.end(hold, "abandoned")
      return left
    })
    if (!use) return
    try {
      const landing = await use.agent.land("end", AbortSignal.any([signal, AbortSignal.timeout(LAND_MS)]))
      log.info("the work of an agent that ended while no Flywheel ran was landed", { sessionId, outcome: landing.kind })
      if (landing.kind === "unlanded" && parent) {
        const notice = await holdQueuedBackgroundNotification(eventWriter, parent.sessionId, parent.conversationId, `The agent "${name}" ended before its last changes reached the project. ${unlandedText(landing.work)}`, `cloud-machine-unlanded:${sessionId}`)
        await served.deliverNotification(parent.sessionId, notice)
      }
    } catch (error) {
      // The next runtime tries it again.
      await use.release("handed_over")
      throw error
    }
    await use.release("settled")
  }

  let sweeping: Promise<void> | undefined
  /** Ends the machines of the project's own images that no hold claims, and repeats what AWS did not answer. */
  function sweep(): Promise<void> {
    sweeping ??= sweepAll().finally(() => { sweeping = undefined })
    return sweeping
  }
  async function sweepAll(): Promise<void> {
    while (!signal.aborted) {
      const all = await holds.all()
      const arns = new Set([...[...images.images()].flatMap(([arn, image]) => image.projectRoot === addressName ? [arn] : []), ...all.map(({ imageArn }) => imageArn)])
      let wait: number | undefined
      for (const arn of arns) {
        const place = placeOf(arn)
        try {
          const swept = await sweepMachines(awsOf(place), arn, holds.claims)
          recorder.accepted(place)
          if (swept.kind === "unresolved") {
            // A request of this runtime gets its answer by itself. One of an earlier runtime does not.
            for (const hold of all) if (hold.machineId === undefined && hold.imageArn === arn && !inUse.has(hold.sessionId)) await holds.name(hold, (await runHeld(awsOf(place), hold)).microvmId)
            wait = UNRESOLVED_MS
          } else if (swept.ended.length > 0) log.info("cloud machines that nobody held were ended", { machines: swept.ended })
        } catch (error) {
          if (signal.aborted) return
          if (refusesIdentity(error)) recorder.refused(place, error.message)
          log.warn("the machines of a project could not be checked; it is tried again", { region: place.region, error: errorMessage(error) })
          wait = SWEEP_AGAIN_MS
        }
      }
      if (wait === undefined) return
      await sleep(wait, signal).catch(() => {})
    }
  }

  /** Reads what an earlier runtime left. */
  const readLeft = async () => {
    const held = Map.groupBy(await holds.all(), ({ sessionId }) => sessionId)
    for (const { sessionId, machineId: machine, installation, lane: startedBy, requestedAtMs } of await holds.foreign()) {
      log.info("another Flywheel started a cloud machine of this project, which only that one can reach or end", { sessionId, machine, installation, lane: startedBy, requestedAtMs })
    }
    const ended: { readonly sessionId: string; readonly agent: EndedAgent }[] = []
    const chats: string[] = []
    for (const sessionId of new Set([...held.keys(), ...await states.sessions()])) {
      const own = held.get(sessionId) ?? []
      const agent = await readEndedAgent(reader, sessionId).catch((error: unknown) => {
        log.warn("the end of an agent could not be read, so its machine is left to a Resume", { sessionId, error: errorMessage(error) })
        return undefined
      })
      for (const { clientToken, machineId, imageArn, requestedAtMs, ending } of own) {
        recorder.add(clientToken, { agent: agent?.name ?? await project.nameOf(sessionId), region: placeOf(imageArn).region, id: machineId, startedAt: requestedAtMs }, ending ? "ending" : "resting")
      }
      for (const hold of own) if (hold.ending) await ends.end(hold, "abandoned")
      if (agent) ended.push({ sessionId, agent })
      else if (served.adoptWorkspace && own.some(hold => !hold.ending) && (await readSessionMetadata(reader, sessionId))?.kind === "chat") chats.push(sessionId)
    }
    return { held, ended, chats }
  }

  const left = readLeft()
  const recovered = left.then(async ({ held, ended, chats }) => {
    if (held.size > 0 || ended.length > 0) log.info("cloud machines of an earlier runtime were found", { agents: held.size, ended: ended.length })
    // Each claims its agent before an open that waits for `left` can, so a Resume begins after the landing.
    await Promise.all(ended.map(async ({ sessionId, agent }) => {
      try { await settleEnded(sessionId, agent, (held.get(sessionId) ?? []).filter(({ ending }) => !ending)) } catch (error) {
        log.warn("the work of an ended agent could not be settled", { sessionId, error: errorMessage(error) })
      }
    }))
    await Promise.all(chats.map(async sessionId => {
      try { await served.adoptWorkspace?.(sessionId) } catch (error) {
        log.warn("the commands of a chat could not be reattached", { sessionId, kind: error instanceof Error ? error.name : typeof error })
      }
    }))
    for (const { sessionId, directory } of await states.orphans()) {
      await landings.release(directory, sessionId)
      await states.drop(sessionId)
    }
    await sweep()
  }).catch((error: unknown) => { if (!signal.aborted) log.warn("the cloud machines of an earlier runtime could not be recovered", { error: errorMessage(error) }) })

  return {
    async hasWorkspace(sessionId) {
      const state = await states.read(sessionId)
      return state !== undefined && !state.settled
    },
    async open({ sessionId, continued, settles, commands, onWait, signal: stop, replacedSession, chat }, place) {
      if (!chat) onWait(continued ? "Connecting to machine" : "Starting machine")
      // Which agents ended is judged before one of them starts again.
      await left.catch(() => {})
      if (chat) {
        if (!commands) throw new Error("A chat workspace requires a command registry.")
        return createChatEnvironment({
          projectRoot, userDataRoot, sessionId, workTree: place.workTree, registry: commands(), onFailure: chat.onFailure,
          claim: async () => {
            const use = await claim(sessionId, async () => {
              stop?.throwIfAborted()
              return begin(sessionId, place, { over: false, chat: true, onWait })
            })
            if (!use) throw new Error("The chat workspace could not be opened.")
            return use
          },
          signal: stop, continued,
        })
      }
      const claimed = claim(sessionId, async () => {
        stop?.throwIfAborted()
        return await begin(sessionId, place, { over: settles === true, onWait, ...(replacedSession ? { replaced: replacedSession } : {}) })
      })
      let use: AgentUse | undefined
      try {
        use = await awaitWithAbortSignal(claimed, stop)
        if (continued && commands) await use?.agent.continues(sessionId, commands(), stop)
      } catch (error) {
        // The abort can come while the use begins. The agent did not get to wait for a Resume, so nothing says that it rests.
        void claimed.then((late) => late?.release("handed_over"), () => {})
        throw error
      } finally { onWait(undefined) }
      if (!use) return undefined
      const { agent, release } = use
      if (!settles) agent.begin()
      return createCloudEnvironment({ agent, projectRoot, userDataRoot, release: (cause) => { void release(cause) } })
    },
    async dispose() {
      // Settles the releases that run, and leaves the rest to the next runtime.
      await Promise.all([...inUse.values()].map(({ release }) => release("handed_over")))
      await Promise.race([ends.settled(), sleep(LEAVE_MS, signal)])
      leaving.abort()
      await recovered
      await recorder.leave()
      for (const writer of writers.values()) writer.dispose()
    },
  }
}
