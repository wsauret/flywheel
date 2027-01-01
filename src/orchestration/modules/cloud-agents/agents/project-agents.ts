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
import { bucketName, identityName, isImageIn, roleArn } from "../account/account-objects.js"
import { createAwsCli } from "../aws/aws-cli.js"
import type { AwsClient } from "../aws/aws-client.js"
import { createAwsClient } from "../aws/aws-client.js"
import { createCloudIdentityCredentials } from "../aws/identity/identity-credentials.js"
import { createCloudIdentityStore, type CloudPlace } from "../aws/identity/identity-store.js"
import { getMachine, sweepMachines } from "../aws/machines.js"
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
import { createMachineHolds, HOLD_IN_FLIGHT_KIND, runHeld, unverifiedOrigin, type HoldOwner } from "./life/machine-holds.js"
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
  readonly aws?: (place: CloudPlace, origin: ServeLane) => AwsClient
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
  const images = { dev: createImageStore(userDataRoot, "dev"), installed: createImageStore(userDataRoot, "installed") }
  const installationOf = (origin: ServeLane) => images[origin].installation()
  const current: HoldOwner = { get installation() { return installationOf(lane) }, lane, projectRoot: addressName }
  const recorder = createLiveRecorder({ store: createLiveStore(userDataRoot, lane), addressName, now })
  const names = createDirectoryNames({ root: projectRoot, data: stateDir }, addressName)
  const stores = (owner: HoldOwner) => createAgentStates({ owner, names, stateDir, reader, writer: eventWriter, installationOf })
  const states = stores(current)
  const load = async (sessionId: string, place?: AgentPlace, continued = false) => {
    const saved = await states.load(sessionId, place?.origin)
    if (!continued || !place || place.origin || saved.state || saved.held.length) return saved
    // With only an earlier placement, keep the current lane when possible. Otherwise the only matching image wins.
    const other = lane === "dev" ? "installed" : "dev"
    if (images[lane].imageOf(addressName, place)?.image.active || !images[other].imageOf(addressName, place)?.image.active) return saved
    return { ...saved, owner: { lane: other, installation: installationOf(other), projectRoot: addressName } satisfies HoldOwner }
  }
  const environmentFiles = (): readonly string[] => cloudAgentsProject(served.config, addressName)?.environment_files ?? []
  const landings = createWorkLandings({ stateRoot: privateGitFolder(stateDir), run, nameOf: names.nameOf, allowsEnvironmentFile: (path) => environmentFiles().includes(path) })
  const conflicts = createConflictTurns()
  const bundleOf = bundle ?? (() => toolHostBundle(run))
  const writers = new Map<string, SessionFactWriter>()
  const projects = new Map<string, MachineProject>()

  /** Machine resources belong to the installation that made the request, even when both lanes use one AWS account. */
  const projectOf = ({ lane: origin, installation }: HoldOwner): MachineProject => {
    const key = `${origin}/${installation}`
    const cached = projects.get(key)
    if (cached) return cached
    const owner = { lane: origin, installation, projectRoot: addressName }
    const adopted = origin !== lane
    const access = createAccessStore(userDataRoot, origin)
    const identities = createCloudIdentityStore(userDataRoot, origin)
    const clients = new Map<string, AwsClient>()
    const awsOf = (place: CloudPlace): AwsClient => {
      const destination = `${place.account}/${place.region}`
      const identity = () => {
        const own = identities.read(place)
        if (adopted && (!installation || own?.roleArn !== roleArn(place.account, identityName(installation, place.region)))) throw unverifiedOrigin()
        return own
      }
      if (adopted && !aws) {
        try { identity() } catch (error) { throw unverifiedOrigin(error) }
      }
      const known = clients.get(destination) ?? aws?.(place, origin) ?? createAwsClient({ region: place.region, signal, credentials: createCloudIdentityCredentials({ place, identity, signal }) })
      clients.set(destination, known)
      return known
    }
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
    const ends = createMachineEnds({ awsOf: ({ imageArn }) => awsOf(placeOf(imageArn)), holds, signal, sleep })
    const share: MachineProject["share"] = async ({ arn }, file, waiting) => {
      const place = placeOf(arn)
      return await shareFile(awsOf(place), bucketName(place.account, place.region), file, { sleep, ...waiting, signal: waiting?.signal ? AbortSignal.any([signal, waiting.signal]) : signal })
    }
    const project: MachineProject = {
      repositoryObservers: served.repositoryObservers,
      projectRoot, stateDir, landings, turns: conflicts, holds, ends, states: stores(owner), reader, awsOf, share, now, sleep, connection,
      imageOf(place) {
        if (installationOf(origin) !== installation) throw unverifiedOrigin()
        return servingImage(images[origin].images(), addressName, place)
      },
      access: createProjectAccess({
        projectRoot, userDataRoot, destination: () => cloudAgentsProject(served.config, addressName),
        read: (_root, place) => access.read(addressName, place),
        cli: createAwsCli({ run, loginShellPath: processLoginShellPath.current }),
      }, rootIdentity),
      groups: createStartGroups({ landings, share, now }),
      live: { ...recorder, get refusal() { return adopted ? undefined : recorder.refusal },
        accepted(place) { if (!adopted) recorder.accepted(place) },
        refused(place, message) {
          if (adopted) return
          recorder.refused(place, message)
          void sweep()
        },
      },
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
        if (adopted) return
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
        if (!adopted) recorder.outdated(["missing"])
      },
    }
    projects.set(key, project)
    return project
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

  /** Verify the request against the originating installation and the recorded placement before a machine can be
   *  connected or ended. A machine id alone does not prove which image it runs. */
  const verified = async ({ owner, held }: Awaited<ReturnType<typeof load>>, place: AgentPlace | undefined) => {
    const project = projectOf(owner)
    if (owner.lane !== lane) {
      if (!place || !owner.installation) throw unverifiedOrigin()
      const known = images[owner.lane].images()
      if (held.some(({ imageArn }) => known.get(imageArn)?.projectRoot !== addressName || !isImageIn(imageArn, place))) throw unverifiedOrigin()
      if (!held.length && !project.imageOf(place)) throw unverifiedOrigin()
      const client = project.awsOf(place)
      try {
        for (const hold of held) {
          // Keep the request unnamed until the launcher records the answer. Only that path can deliver access.
          const machine = hold.machineId === undefined ? await runHeld(client, hold) : await getMachine(client, hold.machineId)
          if (machine && machine.imageArn !== hold.imageArn) throw unverifiedOrigin()
        }
      } catch (error) {
        if (!refusesIdentity(error)) throw error
        throw new Error(`${error.message} Your saved work stays in place. Repair Cloud agents in the ${owner.lane} build and retry.`, { cause: error })
      }
    }
    return project
  }

  /** The kept work of the attempt that this agent replaces, as the agent's own (ARCH-SESSIONS-059). */
  const takeOver = async (sessionId: string, earlier: string, workTree: string, target: MachineProject): Promise<AgentState | undefined> => {
    const kept = await turns.run(earlier, async () => await states.read(earlier))
    const { work, held } = kept?.settled ? resumePoint(kept.work, await states.capture(earlier)) : {}
    if (!kept || !work || !held || kept.start.directory !== workTree) return undefined
    const state: AgentState = { start: kept.start, work, losses: 0, settled: true, continues: earlier }
    await states.keep(sessionId, workTree, held)
    await target.states.write(sessionId, state)
    log.info("an agent continues the changes of an earlier attempt that did not land", { sessionId, earlier })
    return state
  }

  /** Begins the use of an agent. `over`: its run ended, so its work only lands. Undefined when none is left. */
  const begin = async (sessionId: string, place: AgentPlace, { over, replaced, onWait, chat, continued }: { readonly continued?: boolean; readonly chat?: boolean; readonly over: boolean; readonly replaced?: () => Promise<string | undefined>; readonly onWait: ExecutionEnvironmentLaunch["onWait"] }): Promise<AgentUse | undefined> => {
    const saved = await load(sessionId, place, continued)
    const project = await verified(saved, place)
    let { state } = saved
    if (over && (state === undefined || state.settled)) {
      for (const hold of saved.held) await project.ends.end(hold, "abandoned")
      return undefined
    }
    if (!state && !project.imageOf(place)) throw new Error("The project has no usable machine image. Open Cloud agents to check setup and retry.")
    const earlier = state === undefined ? await replaced?.() : undefined
    if (earlier !== undefined) state = await takeOver(sessionId, earlier, place.workTree, project)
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
  const settleEnded = async (sessionId: string, { name, parent }: EndedAgent): Promise<void> => {
    const use = await claim(sessionId, async () => {
      const place = await recordedPlace(reader, sessionId)
      if (place) return await begin(sessionId, place, { over: true, onWait: () => {} })
      const saved = await load(sessionId)
      const project = await verified(saved, place)
      for (const hold of saved.held) await project.ends.end(hold, "abandoned")
      return undefined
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
      const { holds, awsOf } = projectOf(current)
      const arns = [...images[lane].images()].flatMap(([arn, image]) => image.projectRoot === addressName ? [arn] : [])
      let wait: number | undefined
      for (const arn of arns) {
        const place = placeOf(arn)
        try {
          const swept = await sweepMachines(awsOf(place), arn, () => holds.claims(arn))
          recorder.accepted(place)
          if (swept.kind === "unresolved") {
            // Only a sweep that saw a live machine needs an answer before Resume. Other lanes' requests
            // are resolved by their own launch or end, never by a sweep.
            for (const sessionId of (await left).unanswered) {
              if (inUse.has(sessionId)) continue
              const saved = await load(sessionId, await recordedPlace(reader, sessionId))
              if (saved.owner.lane !== lane) continue
              for (const hold of saved.held) {
                if (hold.imageArn !== arn || hold.ending || hold.machineId !== undefined) continue
                await holds.name(hold, (await runHeld(awsOf(place), hold)).microvmId)
              }
            }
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

  /** Inspect local records first. Network recovery runs in the session's own turn so one inaccessible origin
   *  cannot delay an unrelated Resume. */
  const readLeft = async () => {
    const sessions = await reader.sessionsWithInFlight(HOLD_IN_FLIGHT_KIND)
    const ended: { readonly sessionId: string; readonly agent: EndedAgent }[] = []
    const pending: string[] = []
    const unanswered: string[] = []
    const chats: string[] = []
    for (const sessionId of new Set([...sessions, ...await states.sessions()])) {
      try {
        const { owner, held } = await load(sessionId)
        const agent = await readEndedAgent(reader, sessionId)
        for (const { clientToken, machineId, imageArn, requestedAtMs, ending } of held) {
          recorder.add(clientToken, { agent: agent?.name ?? await projectOf(owner).nameOf(sessionId), region: placeOf(imageArn).region, id: machineId, startedAt: requestedAtMs }, ending ? "ending" : "resting")
        }
        if (agent) ended.push({ sessionId, agent })
        else {
          if (held.some(hold => hold.ending)) pending.push(sessionId)
          if (owner.lane === lane && held.some(hold => !hold.ending && !hold.machineId)) unanswered.push(sessionId)
          if (served.adoptWorkspace && held.some(hold => !hold.ending) && (await readSessionMetadata(reader, sessionId))?.kind === "chat") chats.push(sessionId)
        }
      } catch (error) {
        log.warn("a cloud agent could not be verified, so its work is left to a Resume", { sessionId, kind: error instanceof Error ? error.name : typeof error })
      }
    }
    return { sessions, ended, pending, chats, unanswered }
  }

  const recoverPending = async (sessionId: string) => {
    try {
      await turns.run(sessionId, async () => {
        const place = await recordedPlace(reader, sessionId)
        const saved = await load(sessionId, place)
        const project = await verified(saved, place)
        for (const hold of saved.held) if (hold.ending) await project.ends.end(hold, "abandoned")
      })
    } catch (error) {
      log.warn("a cloud machine request could not be recovered", { sessionId, error: errorMessage(error) })
    }
  }

  const left = readLeft()
  const recovered = left.then(async ({ sessions, ended, pending, chats }) => {
    if (sessions.length > 0 || ended.length > 0) log.info("cloud machines of an earlier runtime were found", { agents: sessions.length, ended: ended.length })
    // Each claims its agent before an open that waits for `left` can, so a Resume begins after the landing.
    await Promise.all([
      ...ended.map(async ({ sessionId, agent }) => {
        try { await settleEnded(sessionId, agent) } catch (error) {
          log.warn("the work of an ended agent could not be settled", { sessionId, error: errorMessage(error) })
        }
      }),
      ...pending.map(recoverPending),
    ])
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
      const { state, held } = await load(sessionId)
      return state ? !state.settled : held.some(hold => !hold.ending)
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
        return await begin(sessionId, place, { over: settles === true, continued, onWait, ...(replacedSession ? { replaced: replacedSession } : {}) })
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
      await Promise.race([Promise.all([...projects.values()].map(({ ends }) => ends.settled())), sleep(LEAVE_MS, signal)])
      leaving.abort()
      await recovered
      await recorder.leave()
      for (const writer of writers.values()) writer.dispose()
    },
  }
}
