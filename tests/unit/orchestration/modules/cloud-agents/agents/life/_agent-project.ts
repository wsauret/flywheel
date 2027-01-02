import { afterEach } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Redacted } from "effect"
import { abortableSleep } from "../../../../../../../src/infra/timing/abort.js"
import type { ProjectStateDir } from "../../../../../../../src/infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { NEVER_HELD } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/execution/processor-claims.js"
import { createDirectoryNames } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/directory-names.js"
import { createAgentMachine } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-machine.js"
import { createAgentStates } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-state.js"
import { createMachineEnds } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-ends.js"
import { createMachineHolds } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import type { MachineProject } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-launch.js"
import { createStartGroups } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/start-groups.js"
import { createLiveRecorder } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-recorder.js"
import type { LiveProject } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-store.js"
import { createAwsClient } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { AwsError } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/aws-error.js"
import { createMachineToken } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/machines.js"
import { createConflictTurns } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/conflict-turns.js"
import type { AgentWork, Capture, Landing } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"
import type { ToolHost } from "../../../../../../../src/orchestration/modules/cloud-agents/tool-host/tool-host.js"
import { createBackgroundWorkRegistry } from "../../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createSessionFactWriter } from "../../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { projectFolders, temporaryDirectories } from "../../../../../../helpers/directories.js"
import { countStateRequests } from "../../../../../../helpers/state-requests.js"
import { fakeFetch } from "../../../../../../helpers/fake-fetch.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "../../_fake-aws.js"
import { inMemorySockets, toolHost } from "../../_in-memory-machine.js"

export const AGENT = "agent-1"
export const PLACE = { account: ACCOUNT, region: REGION }
const HOUR = 60 * 60_000
export const hours = (count: number): number => count * HOUR

/** The files of a directory are one short text here, and a commit is the hexadecimal form of that text. `mark` gives the
 *  same files another commit. */
export const commitOf = (files: string, mark = " "): string => Buffer.from(mark + files).toString("hex").padEnd(64, "0")
const filesOf = (commit: string): string => Buffer.from(commit, "hex").toString().slice(1).replaceAll("\0", "")

interface FakeMachine { files: string; readonly sockets: ReturnType<typeof inMemorySockets>; readonly host: ToolHost }

/** A project whose agents work on machines: a fake AWS, a real tool host for each machine in memory, the real store, and
 *  directories whose files are one text. Nothing here waits for a clock: `clock` states the time. */
export function agentProject(root: string) {
  mkdirSync(join(root, ".flywheel"), { recursive: true })
  const store = createSqliteEventStore(join(root, "store.sqlite"))
  const requests = countStateRequests(asAsyncEventReadSurface(store))
  const { reader } = requests
  const writer = asAsyncEventWriter(store)
  const stop = new AbortController()
  const cloud = fakeAws()
  const clock = { now: Date.now() }
  const now = (): number => clock.now
  const directory = { files: "start" }
  const machines = new Map<string, FakeMachine>()
  const live = new Map<string, LiveProject>()
  const landed: AgentWork[] = []
  /** What the next landings answer in place of a landing. */
  const landings: ((work: AgentWork) => Landing | Promise<Landing>)[] = []
  const memory = { usedMiB: 512, kills: 0 }
  const readProc = (path: string): string => path === "/proc/vmstat"
    ? `oom_kill ${memory.kills}\n`
    : `MemTotal: 8388608 kB\nMemAvailable: ${(8192 - memory.usedMiB) * 1024} kB\n`
  const captured = { count: 0 }
  /** How long a machine that AWS says runs can say nothing before it ends. The machines here say nothing by themselves,
   *  so only a test about a silent machine makes this short, once its machine is silent. */
  const silence = { endsMs: 60_000 }
  /** What the start of a machine's files, a capture, and AWS's answer to a termination wait for. */
  const answers = { start: async (): Promise<void> => {}, capture: async (): Promise<void> => {}, termination: async (): Promise<void> => {} }

  const machineAt = (id: string): FakeMachine => {
    const known = machines.get(id)
    if (known) return known
    const made: FakeMachine = { files: "image", sockets: inMemorySockets(() => made.host), host: toolHost({ readProc, directories: { canonicalPath: async ({ path }) => ({ path }), directory: async () => { throw new Error("unused") } }, work: {
      ready: async () => {},
      start: async ({ commit }) => {
        await answers.start()
        made.files = filesOf(commit)
        return {}
      },
      capture: async ({ base, since, conflicts }) => {
        await answers.capture()
        const commit = commitOf(made.files)
        const blocked = { unresolved: conflicts.filter(() => made.files.includes("<<<")), unread: [] }
        return commit === since || made.files === filesOf(base) ? { answer: { kind: "unchanged", ...blocked } }
          : { answer: { kind: "captured", commit, changed: ["a.txt"], ...blocked }, bytes: new TextEncoder().encode(made.files) }
      },
      merge: async ({ project, base }) => {
        if (made.files === filesOf(base)) {
          made.files = filesOf(project)
          return { conflicts: [] }
        }
        made.files = `<<<${made.files}|${filesOf(project)}>>>`
        return { conflicts: ["a.txt"] }
      },
      // A question that the machine never answers.
      leftovers: () => new Promise(() => {}),
    } }) }
    machines.set(id, made)
    return made
  }

  const aws = createAwsClient({ region: REGION, signal: stop.signal, credentials: signIn(), openBucket: cloud.openBucket, sleep: async () => { await Bun.sleep(1) }, fetch: fakeFetch((input, init) => cloud.fetch(input, init)) })
  /** The identity that AWS refuses, for each question that it is asked. */
  const identity = { refused: false }
  const refusal = (): AwsError => new AwsError({ kind: "identity-refused", ...PLACE, detail: "Untrusted certificate." })
  const guarded: typeof aws = { ...aws, lambda: async (...call) => {
    if (identity.refused) throw refusal()
    if (call[0] === "TerminateMicrovm") await answers.termination()
    return await aws.lambda(...call)
  } }

  const work: MachineProject["landings"] = {
    async refresh(_directory, _agent, base) {
      const project = commitOf(directory.files)
      return project === base ? undefined : { project, pack: new Uint8Array(), changed: ["a.txt"] }
    },
    async capture() {
      captured.count += 1
      return { directory: root, commit: commitOf(directory.files), ignoreRules: { excludes: "", pathspecs: [] }, unread: [], withheld: [], submodules: [], setup: { setupScript: "", dependencyFiles: "" },
        checkout: { format: "sha256", head: commitOf("head"), shallow: "", lineEndings: {} } } satisfies Capture
    },
    startOf: async () => ({ pack: new Uint8Array(1), setup: { setupScript: "", dependencyFiles: "" } }), packInto: async () => "", measure: async () => ({ files: 0, bytes: 0 }),
    restore: async (restored) => commitOf(filesOf(restored.work), "+"),
    async land(agentWork) {
      landed.push(agentWork)
      const answer = landings.shift()
      if (answer) return await answer(agentWork)
      if (agentWork.unlandable) return { kind: "failed", reason: agentWork.unlandable.reason, files: agentWork.unlandable.files, published: [], kept: { gitDir: "/kept", commit: agentWork.work } }
      directory.files = filesOf(agentWork.work)
      return { kind: "landed", base: agentWork.work, left: [], published: [] }
    },
    release: async () => {},
  }

  /** One runtime of Flywheel, which a crash ends without a word. `askMs` is how long a machine can be silent before AWS
   *  is asked whether it lives, which is how a runtime finds a machine that `kill` ended. */
  const runtime = ({ askMs = 60, stateDir = projectFolders(root).stateDir, lane = "installed" }: {
    readonly askMs?: number
    readonly stateDir?: ProjectStateDir
    readonly lane?: "installed" | "dev"
  } = {}) => {
    const leaving = new AbortController()
    const sleep = async (ms: number, signal: AbortSignal): Promise<void> => { await abortableSleep(ms > 60_000 ? 60_000 : 1, signal) }
    const installationOf = (build: typeof lane) => `here-${build}`
    const owner = { installation: installationOf(lane), lane, projectRoot: root }
    const holds = createMachineHolds({ reader, writer, now, owner })
    const states = createAgentStates({ owner, installationOf, names: createDirectoryNames({ root, data: stateDir }, root), stateDir, reader, writer })
    const ends = createMachineEnds({ awsOf: () => guarded, holds, signal: leaving.signal, sleep })
    const share = async () => ({ address: "https://bucket.test/file", sha256: "0".repeat(64), [Symbol.asyncDispose]: async () => {} })
    const recorder = createLiveRecorder({ addressName: root, now, store: { read: () => live, write: async (key, value) => { live.set(key, value) } } })
    const image = { arn: cloud.arnOf("flywheel-project"), version: "3.0", inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "image", head: "head" } }
    const project: MachineProject = {
      projectRoot: root, stateDir, landings: work, turns: createConflictTurns(), holds, ends, states, live: recorder, reader, now, sleep, share,
      groups: createStartGroups({ landings: work, share, gatherMs: 1, now }),
      access: async () => undefined,
      awsOf: () => guarded, imageOf: () => image, bundle: async () => ({ digest: "0123456789abcdef", sha256: "0".repeat(64), bytes: 1, runtime: "1", path: "/bundle" }), sharedToolHost: async () => { throw new Error("the image has this build") },
      get silentMs() { return silence.endsMs }, skillPackages: () => [], nameOf: async (id) => id, conversationOf: async () => "conversation", judge: () => {}, imageGone: () => {},
      addressOf: (client, { microvmId }) => async () => {
        await createMachineToken(client, microvmId, 60)
        return { url: microvmId, headers: Redacted.make({}) }
      },
      writerOf: (sessionId) => createSessionFactWriter({ sessionId, writer }),
      connection: { openSocket: (address, events) => machineAt(address.url).sockets.openSocket(address, events), timings: { tickMs: 2, reopenMs: 10_000, askMs, askAgainMs: 20, retryMs: 1, longestRetryMs: 2, firstRetryMs: 1 } },
    }
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
    const waits: (string | undefined)[] = []
    return {
      project, holds, ends, states, registry, waits,
      async agent(sessionId = AGENT, options: { readonly over?: boolean; readonly chat?: boolean } = {}) {
        const agent = createAgentMachine({ project, sessionId, place: PLACE, workTree: root, state: await states.read(sessionId), onWait: (text) => { waits.push(text) }, ...options })
        return {
          ...agent,
          get failure() { return agent.failure },
          /** One call that can change files. The machine's id comes back. */
          write: async (files: string): Promise<string> => await agent.call(sessionId, registry, { writes: true }, async () => {
            const [id = ""] = running()
            machineAt(id).files = files
            return id
          }),
          read: async (): Promise<string> => await agent.call(sessionId, registry, {}, async () => machineAt(running()[0] ?? "").files),
        }
      },
      crash: () => { leaving.abort() },
    }
  }
  const running = (): string[] => cloud.machines.filter(({ state }) => state === "RUNNING").map(({ microvmId }) => microvmId)

  return {
    cloud, clock, memory, directory, landed, landings, captured, silence, answers, identity, live, runtime, running, machineAt, requests,
    /** AWS ends a machine by itself, and its socket drops. */
    kill(id: string): void {
      Object.assign(cloud.machines.find(({ microvmId }) => microvmId === id)!, { state: "TERMINATED" })
      const { sockets } = machineAt(id)
      sockets.reach(false)
      sockets.cut()
    },
    close: () => {
      stop.abort()
      store.close()
    },
  }
}

export type Project = ReturnType<typeof agentProject>
export type Runtime = ReturnType<Project["runtime"]>
export type Agent = Awaited<ReturnType<Runtime["agent"]>>

/** Each suite owns its cleanup stack, even when another suite imports this fixture first. */
export function machineFixture() {
  const directory = temporaryDirectories()
  const closers: (() => Promise<void> | void)[] = []
  afterEach(async () => { for (const close of closers.splice(0).toReversed()) await close() })

  function project(): Project {
    const made = agentProject(directory("cloud-agent-"))
    closers.push(made.close)
    return made
  }
  function runtimeOf(of: Project, options?: Parameters<Project["runtime"]>[0]): Runtime {
    const made = of.runtime(options)
    closers.push(made.crash)
    return made
  }
  async function agentOf(runtime: Runtime, options?: Parameters<Runtime["agent"]>[1]): Promise<Agent> {
    const agent = await runtime.agent(AGENT, options)
    closers.push(async () => { await agent.release("handed_over") })
    return agent
  }
  return { project, runtimeOf, agentOf, closers }
}

/** A command that runs on the machine. */
export const trackBuild = (runtime: Runtime, done = new Promise<{ status: "completed"; content: string }>(() => {})): void => {
  const meta = { id: "command-1", type: "background_command", description: "bun run build", summary: "Build the app", toolUseId: "call-1", notificationKey: "command:command-1" } as const
  runtime.registry.track({
    done, startedAtMs: 0, hostClose: "detach", kill: { run: () => {} }, readOutput: async () => "", meta,
    command: { owner: "machine", meta, logPath: "/log", startedAtMs: 0, heldTime: NEVER_HELD, stoppedBy: () => undefined, lastOutputAt: async () => undefined, callResult: async () => undefined },
  })
}
