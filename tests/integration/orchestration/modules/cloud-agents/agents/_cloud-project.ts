import { afterAll, afterEach, beforeAll } from "bun:test"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createCliLauncher } from "../../../../../../src/cli/account-service/runtime-launch.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import type { ServeLane } from "../../../../../../src/infra/platform/cli-subprocess.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { openProject } from "../../../../../../src/infra/projects/project-records.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { abortableSleep } from "../../../../../../src/infra/timing/abort.js"
import type { ExecutionEnvironment } from "../../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { settleProjectPlace } from "../../../../../../src/orchestration/app-service/place/settle-project-place.js"
import { defaultModuleState } from "../../../../../../src/orchestration/config/module-descriptor.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import { createCloudEnvironments } from "../../../../../../src/orchestration/modules/cloud-agents/agents/contribution.js"
import { createAwsClient } from "../../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { changeCloudAgentsProject } from "../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { CLOUD_BASE, imageInputsOf } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import { createImageStore } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import { startFilesOf } from "../../../../../../src/orchestration/modules/cloud-agents/landing/start-files.js"
import { createHostWork } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-work.js"
import { hostDirectories } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-directories.js"
import type { ToolHost } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/tool-host.js"
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import type { BackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { contentEvidence } from "../../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import type { ExecutionEnvironmentLaunch } from "../../../../../../src/orchestration/module-contract/module-execution-environments.js"
import { buildSubagentCompleted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { prepareWorkspaceState } from "../../../../../../src/orchestration/workspace-state/workspace-state.js"
import { accountAt, accountOfEarlierRelease, temporaryDirectories } from "../../../../../helpers/directories.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "../../../../../unit/orchestration/modules/cloud-agents/_fake-aws.js"
import { inMemorySockets, toolHost } from "../../../../../unit/orchestration/modules/cloud-agents/_in-memory-machine.js"
import { addSubagentChild } from "../../../../../unit/orchestration/session/_child-session-reconciliation-fixtures.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js"
import { bashExecution, makeMockOwnedProcess, ownedSpawnProbe, streamOf, type OwnedExit } from "../../../../../unit/orchestration/agent-runtime/tools/bash/_bash-fixtures.js"
import { landingHarness } from "../landing/_landing-harness.js"

export const PARENT = { sessionId: "chat", conversationId: "chat-conversation" }
export const agentOf = (index: number): string => `child-${index}`

export async function until(what: string, holds: () => Promise<boolean> | boolean): Promise<void> {
  for (let turn = 0; turn < 1_000; turn += 1) {
    if (await holds()) return
    await Bun.sleep(10)
  }
  throw new Error(`never: ${what}`)
}

/** The machines of a project across its runtimes, with real Git, real landings, the project's real store in its real
 *  place, and a real tool host for each machine, whose files are a second directory here. */
export function cloudProjects() {
  const project = landingHarness()
  const directory = temporaryDirectories()
  let launcher: Awaited<ReturnType<typeof createCliLauncher>>
  let run: OwnedCommandRunner
  beforeAll(async () => {
    launcher = await createCliLauncher()
    run = ownedCommandRunner(launcher.scope)
  })
  afterAll(async () => { await launcher.dispose() })
  const closers: (() => Promise<void> | void)[] = []
  afterEach(async () => { for (const close of closers.splice(0).toReversed()) await close() })

  /** `data`: where the project's data is, in its own folder or in its entry in the Flywheel folder. */
  return async function cloudProject({ data = "folder", isSetUp = true, lane = "installed" }: { readonly lane?: ServeLane; readonly data?: "folder" | "entry"; readonly isSetUp?: boolean } = {}) {
    const home = await project()
    const stop = new AbortController()
    const cloud = fakeAws()
    const aws = createAwsClient({ region: REGION, signal: stop.signal, credentials: signIn(), openBucket: cloud.openBucket, sleep: async () => {}, fetch: cloud.fetch })
    closers.push(() => { stop.abort() })
    const bundle = { digest: "0123456789abcdef", sha256: "0".repeat(64), bytes: 1, runtime: CLOUD_BASE.runtime, path: "/bundle" }
    const image = await home.capture("image")
    const packs = directory("cloud-image-")
    await home.landings.packInto(packs, image.directory, image.commit)
    const arn = cloud.arnOf("flywheel-project")

    /** A Flywheel folder, such as the person's own or that of a container. */
    async function flywheel(place: "folder" | "entry") {
      const userDataRoot = join(directory("cloud-user-data-"), ".flywheel")
      mkdirSync(userDataRoot)
      const account = (place === "folder" ? accountOfEarlierRelease : accountAt)(userDataRoot)
      const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
      closers.push(async () => { await config.dispose() })
      return {
        userDataRoot, account, config,
        /** Sets the project at `root` up, as its first path names it. */
        async setUp(root = home.root, target: ServeLane = lane): Promise<void> {
          await createImageStore(userDataRoot, target).update(target === lane ? arn : cloud.arnOf(`flywheel-project-${target}`), () => ({
            projectRoot: root, active: { version: "1.0", builtAt: Date.now(), inputs: imageInputsOf(image, bundle) },
          }))
          await changeCloudAgentsProject(config, root, () => ({ profile: "work", region: REGION, account: ACCOUNT, agents: "cloud-machines", environment_files: [] }))
        },
      }
    }
    const own = await flywheel(data)
    if (isSetUp) await own.setUp()

    /** Opens the project at `root` as a start of Flywheel does. */
    async function openAt(root: string, by: typeof own) {
      const opened = openProject(by.userDataRoot, root)
      const directories = await settleProjectPlace(by.account, opened, { run, buildProven: async () => true })
      const { dbFile, generation } = prepareWorkspaceState(directories)
      const store = createSqliteEventStore(dbFile)
      let isOpen = true
      return {
        by, root, directories, store, reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), addressName: opened.address.name,
        close(): void {
          if (!isOpen) return
          isOpen = false
          store.close()
          generation.release()
        },
      }
    }
    let at = await openAt(home.root, own)
    closers.push(() => { at.close() })

    interface TestMachine { readonly root: string; readonly sockets: ReturnType<typeof inMemorySockets>; readonly ready: Promise<ToolHost>; readonly endCommands: () => void }
    const machines = new Map<string, TestMachine>()
    /** The machine at an address, which boots from the image at its first socket. */
    const machineAt = (id: string): TestMachine => {
      const known = machines.get(id)
      if (known) return known
      const top = directory("cloud-machine-")
      const root = join(top, "project")
      let host: ToolHost | undefined
      const commandsEnd = Promise.withResolvers<OwnedExit>()
      const endCommands = (): void => { commandsEnd.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" }) }
      closers.push(endCommands)
      const { spawnOwned } = ownedSpawnProbe(() => makeMockOwnedProcess({ stdout: streamOf(""), exited: commandsEnd.promise }))
      const boot = async (): Promise<ToolHost> => {
        const work = createHostWork({ home: top, run, path: () => process.env.PATH, setupRan: async () => {} })
        await work.start(startFilesOf(image, { workTree: root, runsSetup: false }), { directory: packs })
        host = toolHost({ spawnOwned, directories: hostDirectories, work: { ...work, start: (files, objects) => work.start({ ...files, workTree: root }, objects) } })
        return host
      }
      const made: TestMachine = { root, endCommands, ready: boot(), sockets: inMemorySockets(() => {
        if (!host) throw new Error("the machine boots")
        return host
      }) }
      machines.set(id, made)
      return made
    }

    const machineOf = async (sessionId: string): Promise<string | undefined> => {
      for (const { payload } of await at.reader.readInFlight(sessionId, "cloud-machine.hold")) {
        if (typeof payload === "object" && payload !== null && "machineId" in payload && !("ending" in payload)) return String(payload.machineId)
      }
      return undefined
    }

    /** One runtime of Flywheel over the project as it is open now. Its `leave` is a planned exit. */
    const runtime = (managed = false, serving: ServeLane = lane) => {
      const told: string[] = []
      const calls: { origin: ServeLane; action: string }[] = []
      const { root, directories, reader, writer, addressName, by: { config } } = at
      const environments = createCloudEnvironments(serving, {
        managedHost: async () => managed, bundle: async () => bundle,
        aws: (_place, origin) => ({
          ...aws,
          lambda(action, method, path, answer, input) {
            calls.push({ origin, action })
            return aws.lambda(action, method, path, answer, input)
          },
        }),
        sleep: async (ms, signal) => { await abortableSleep(ms > 60_000 ? ms : 5, signal) },
        connection: {
          openSocket: (address, events) => machineAt(new URL(address.url).hostname.split(".")[0] ?? "").sockets.openSocket(address, events),
          timings: { tickMs: 5, reopenMs: 60_000, askMs: 60_000, retryMs: 5, longestRetryMs: 5, firstRetryMs: 5 },
        },
      })
      const served = environments.serve({
        directories, addressName, projectionReader: reader, eventWriter: writer, launcher: launcher.scope,
        config, skillPackages: () => [], deliverNotification: async (_parent, { text }) => { told.push(text); return true },
      })
      let left: Promise<void> | undefined
      const leave = (): Promise<void> => {
        left ??= served.dispose()
        return left
      }
      closers.push(leave)
      const open = async (index: number, options: Partial<ExecutionEnvironmentLaunch> = {}): Promise<ExecutionEnvironment> => {
        const environment = await environments.open({
          sessionId: agentOf(index), projectRoot: root, executionCwd: root, publishes: false, needsThisComputer: false, continued: false, headless: false,
          repeatsMeasurement: async () => false, onWait: () => {}, ...options,
        })
        if (!environment) throw new Error("the agent works on the project's computer")
        return environment
      }
      return { told, calls, leave, open, environments }
    }

    return {
      home, flywheel, own, cloud, aws, arn, runtime, machineOf, machineAt,
      /** The folder of the project as it is open now. */
      get root() { return at.root },
      get store() { return at.store },
      get reader() { return at.reader },
      get directories() { return at.directories },
      /** Closes the project, lets `change` happen, and opens it at `root`. */
      async reopen(root = at.root, { by = at.by, change = () => {} }: { readonly by?: typeof own; readonly change?: () => void } = {}): Promise<void> {
        at.close()
        change()
        at = await openAt(root, by)
      },
      running: (): string[] => cloud.machines.filter(({ state }) => state === "RUNNING").map(({ microvmId }) => microvmId),
      /** Starts an agent whose machine has its files, and answers the environment and the folder of its files there. */
      async started(from: ReturnType<typeof runtime>, index: number, options: Partial<ExecutionEnvironmentLaunch> = {}) {
        const { root, store, writer } = at
        if (store.read({ aggregateId: `session:${PARENT.sessionId}` }).length === 0) {
          store.append(buildSessionMetadataAppend(PARENT.sessionId, buildSessionCreatedFact({
            kind: "chat", command: "chat", label: "Chat", lifecycleState: "active", executionCwd: root, conversationId: PARENT.conversationId, lastUpdated: "2026-01-01T00:00:00.000Z",
          })))
        }
        if (!options.continued) {
          await addSubagentChild(store, writer, root, PARENT.sessionId, PARENT.conversationId, index, "created")
          // The helper makes the session folder in the project's folder, also when the data is not there.
          if (at.directories.stateDir !== projectStateDir(root)) rmSync(projectStateDir(root), { recursive: true, force: true })
        }
        const environment = await from.open(index, options)
        await environment.mutationPath(join(options.executionCwd ?? root, "lines.txt"))
        const id = await machineOf(agentOf(index)) ?? ""
        const machine = machineAt(id)
        return {
          environment, id, endCommands: machine.endCommands,
          write: (path: string, text: string): void => { writeFileSync(join(machine.root, path), text) },
          text: (path: string): string => readFileSync(join(machine.root, path), "utf8"),
        }
      },
      /** The agent starts a command that runs on its machine until `endCommands`. */
      async runsCommand(environment: ExecutionEnvironment, index: number, backgroundTasks: BackgroundWorkRegistry, input: { readonly command: string; readonly summary: string }) {
        const { root, directories: { projectRoot, stateDir, userDataRoot }, writer } = at
        const [sessionId, call, evidence] = [agentOf(index), { ...input, background: true }, contentEvidence(JSON.stringify(input))]
        const identity = { toolUseId: "call-1", modelRequestId: "request-1" }
        const facts = createSessionFactWriter({ sessionId, writer })
        await facts.record({ type: "tool.input.completed", version: 2, actor: "agent", payload: {
          ...identity, providerCallId: "call-1", providerToolName: "bash", toolName: "bash", input: call, inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview,
          executionMode: "background", traceKind: "tool", childHasOwnViewport: false,
        } })
        facts.dispose()
        const bash = environment.tool("bash", createBashDefinition({ ...bashExecution(), platform: "linux" }), testKernelToolDeps({ sessionId, backgroundTasks, capabilities: { available: () => true } }))
        const { outcome, content } = await bash.execute(call, dispatchedToolContext({ ...identity, executionCwd: root, projectRoot, stateDir, userDataRoot, scratchDir: directory("cloud-command-"), artifactScopeId: sessionId, retrievalSessionId: sessionId, sessionId,
          capabilityAccess: { available: () => true, admit: async ({ operation, required }) => ({ ok: true, grant: { ...defaultModuleState(), operation, required } }) },
        }))
        if (outcome === "error") throw new Error(String(content))
        return content
      },
      /** The run of an agent ends while no runtime hears of it. */
      async completes(index: number, status: "completed" | "partial" | "failed" = "completed"): Promise<void> {
        const child = createSessionFactWriter({ sessionId: agentOf(index), writer: at.writer })
        await child.record(buildSubagentCompleted({ childRunId: `run-${index}`, status, isError: status === "failed", content: "Done.", durationMs: 1 }))
        child.dispose()
      },
      left: async (index: number): Promise<readonly unknown[]> => (await at.reader.readInFlight(agentOf(index), "cloud-machine.agent")).map(({ payload }) => payload),
    }
  }
}
