import { it } from "bun:test"
import { Redacted } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultModuleState } from "../../../../../src/orchestration/config/module-descriptor.js"
import type { StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { NO_CONTENT } from "../../../../../src/infra/substrate/runtime-facts/tool-content.js"
import { DEFAULT_FOREGROUND_HOLD_MS } from "../../../../../src/orchestration/agent-runtime/tools/kernel-tool-deps.js"
import { createBashDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { FileReadLedger } from "../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js"
import { createToolPathReader } from "../../../../../src/orchestration/agent-runtime/tools/files/tool-paths.js"
import type { DispatchedToolContext, RuntimeTool, RuntimeToolInput, ToolContext, ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { OpenMachineSocket } from "../../../../../src/orchestration/modules/cloud-agents/connection/machine-connection.js"
import { openMachine, type Machine, type MachineInput } from "../../../../../src/orchestration/modules/cloud-agents/connection/machine.js"
import { MessageStream } from "../../../../../src/orchestration/modules/cloud-agents/messages/message-stream.js"
import { decodeHomeMessage, type HomeMessage, type HostMessage } from "../../../../../src/orchestration/modules/cloud-agents/messages/messages.js"
import { createToolHost, type ToolHost, type ToolHostDependencies } from "../../../../../src/orchestration/modules/cloud-agents/tool-host/tool-host.js"
import { parseFileChangeFact, type FileChangeFact } from "../../../../../src/orchestration/session/file-mutations/file-mutation-facts.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js"
import { projectFolders } from "../../../../helpers/directories.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { testKernelToolDeps } from "../../../../helpers/request-tool-surface.js"
import { bashExecution, makeMockOwnedProcess, ownedSpawnProbe, streamOf, type OwnedExit } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

export const SESSION = "agent-1"
const timings = { tickMs: 5, reopenMs: 60_000, askMs: 120_000, retryMs: 1, longestRetryMs: 2 }

/** The sockets between the two sides, in memory. A side that closes one is heard to the end. `cut` drops the open one with
 *  what is on its way. */
export function inMemorySockets(host: () => ToolHost) {
  let open: { cut: () => void; held: () => boolean } | undefined
  let reachable = true
  let opened = 0
  const openSocket: OpenMachineSocket = (_address, events) => {
    let alive = reachable
    const later = (act: () => void): void => { queueMicrotask(() => { if (alive) act() }) }
    let connection: ReturnType<ToolHost["accept"]> | undefined
    const cut = (): void => {
      if (!alive) return
      alive = false
      connection?.closed()
      queueMicrotask(events.closed)
    }
    if (!alive) queueMicrotask(events.closed)
    else {
      opened += 1
      open = { cut, held: () => alive }
      connection = host().accept({ send: (data) => { later(() => { events.received(data) }) }, close: () => { later(cut) } })
      later(events.opened)
    }
    return { send: (data) => { later(() => { connection?.receive(data) }) }, close: () => { later(cut) } }
  }
  return {
    openSocket,
    cut: () => { open?.cut() },
    /** Whether a new socket reaches the machine. */
    reach: (value: boolean) => { reachable = value },
    count: () => opened,
    /** Whether a runtime still holds a socket to the machine. */
    held: () => open?.held() ?? false,
  }
}

export function toolHost(overrides: Partial<ToolHostDependencies> = {}): ToolHost {
  const unused = async (): Promise<never> => { throw new Error("unused") }
  return createToolHost({
    build: "0123456789abcdef", spawnOwned: ownedSpawnProbe().spawnOwned, shellReady: async () => {}, replace: unused,
    work: { ready: async () => {}, start: unused, capture: unused, merge: unused, leftovers: unused },
    directories: { directory: unused, canonicalPath: unused },
    // No test ends a tool host, so its clock would tick on in the tests of other files. No machine is suspended here.
    suspended: { observe: () => {}, stop: () => {}, ofCommand: () => ({ heldMs: () => 0, hold: () => undefined, wait: () => undefined, others: () => 0 }) },
    readProc: () => "",
    ...overrides,
  })
}

/** A tool host that an agent's command took over. It speaks the messages of a tool host and says what `answer` gives, so a
 *  test states exactly what the project's computer hears. */
export function hostileToolHost(answer: (message: HomeMessage) => HostMessage | undefined = () => undefined) {
  const heard: HomeMessage[] = []
  const stream: MessageStream<HostMessage> = new MessageStream<HostMessage>((document) => {
    const message = decodeHomeMessage(document)
    heard.push(message)
    const said = answer(message)
    if (said) stream.send(said)
  })
  const openSocket: OpenMachineSocket = (_address, events) => {
    queueMicrotask(events.opened)
    return { close: () => {}, send: (data) => {
      if (typeof data !== "string") stream.receive(data)
      else queueMicrotask(() => {
        events.received(JSON.stringify({ kind: "opened", version: 1, state: "new", build: "0123456789abcdef", received: 0, nowMs: Date.now() }))
        stream.attach({ send: (frame) => { queueMicrotask(() => { events.received(frame) }) } }, 0)
        stream.send({ kind: "synced" })
      })
    } }
  }
  let events = 0
  return {
    openSocket, heard,
    say: (message: HostMessage) => { stream.send(message) },
    tell: (event: Extract<HostMessage, { kind: "event" }>["event"]) => { stream.send({ kind: "event", number: events += 1, event }) },
    requests: () => heard.flatMap((message) => message.kind === "request" ? [message.request] : []),
  }
}

/** What a session's store and its conversation hold, which a crash of the runtime does not lose. */
export function durableSession() {
  const facts: FileChangeFact[] = []
  const nodes = new Set<string>()
  const notices = new Map<string, string>()
  const recordedResults = new Set<string>()
  return { facts, nodes, notices, recordedResults }
}
type DurableSession = ReturnType<typeof durableSession>

/** The calls that the session of each project recorded. The input of a call is stored before the call runs, so every later
 *  runtime reads it, also one whose test gives it another `durableSession`. */
const recordedCalls = new Map<string, Map<string, StoredFact["payload"]>>()
const NO_TEXT = { bytes: 0, sha256: "0".repeat(64) }

/** A runtime of the project's computer that uses a machine for one session, with the session's real registry. */
export function homeRuntime(input: {
  readonly name?: string
  readonly sessionId?: string
  /** A machine that is open already, for a session that opens later. */
  readonly opened?: Machine
  readonly root: string
  readonly openSocket: OpenMachineSocket
  readonly stored?: DurableSession
  readonly machine?: Partial<MachineInput>
  /** The store of the session fails with what these throw: before a read, before a batch is stored, or after it. */
  readonly beforeRead?: () => void
  readonly beforeWrite?: () => void
  readonly afterWrite?: () => void | Promise<void>
  /** The notice of a command is held durably once this settles. */
  readonly noticeHeld?: () => Promise<void>
  readonly holdsWatchEvents?: () => boolean
  readonly holdSeconds?: number
  readonly kernel?: Parameters<typeof testKernelToolDeps>[0]
}) {
  const { root, stored = durableSession(), name = "runtime-1" } = input
  const losses: string[] = []
  const machine = input.opened ?? openMachine({
    machine: "machine-1", runtime: name, met: false, ...projectFolders(root), workTree: root, skillPackages: [], timings, offerAgainMs: 5,
    address: async () => ({ url: "ws://machine.test", headers: Redacted.make({ authorization: "machine-credential" }) }),
    lives: async () => true, lost: ({ reason }) => { losses.push(reason) }, openSocket: input.openSocket, ...input.machine,
  })
  const registry = createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: (text, key = "") => {
      stored.notices.set(key, text)
      return input.noticeHeld?.()
    },
    ...(input.holdsWatchEvents ? { holdsWatchEvents: input.holdsWatchEvents } : {}),
  })
  const inputs = recordedCalls.get(root) ?? new Map<string, StoredFact["payload"]>()
  recordedCalls.set(root, inputs)
  const held: string[][] = []
  const foregroundBashHold = createForegroundBashHoldController((ids) => { held.push([...ids]) })
  const session = machine.session({
    sessionId: input.sessionId ?? SESSION, registry,
    writer: {
      stageSessionContentNodes: async (rows) => { for (const { sha256 } of rows) stored.nodes.add(sha256) },
      recordBatch: async (batch) => {
        input.beforeWrite?.()
        stored.facts.push(...batch.map(parseFileChangeFact))
        await input.afterWrite?.()
        return []
      },
    },
    reader: {
      async readSlice({ types, toolUseIds }) {
        input.beforeRead?.()
        return {
          toolContent: NO_CONTENT,
          facts: [
            ...stored.facts.map(({ type, version, actor, payload }) => ({ type, version, actor, payload: { ...payload } })),
            ...(toolUseIds ?? []).filter((id) => stored.recordedResults.has(id)).map((toolUseId) => ({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId, outcome: "ok", contentBytes: NO_TEXT.bytes, contentSha256: NO_TEXT.sha256, contentPreview: "", contentTruncated: false, originalContentBytes: NO_TEXT.bytes, originalContentSha256: NO_TEXT.sha256 } })),
            ...[...inputs].filter(([id]) => toolUseIds?.includes(id)).map(([, payload]) => ({ type: "tool.input.completed", version: 2, actor: "agent", payload })),
          ].filter(({ type }) => types?.includes(type) !== false).map((fact, index) => ({ id: String(index), aggregateId: `session:${SESSION}`, sessionId: SESSION, timestamp: 0, seq: index, position: index, ...fact })),
        }
      },
    },
  })
  const scratchDir = join(root, ".flywheel", "sessions", SESSION, "scratch")
  mkdirSync(scratchDir, { recursive: true })
  const readLedger = new FileReadLedger()
  const kernel = testKernelToolDeps({ capabilities: { available: () => true }, foregroundBashHold, foregroundBashHoldSeconds: input.holdSeconds ?? DEFAULT_FOREGROUND_HOLD_MS / 1_000, ...input.kernel })

  /** One call as the dispatcher makes it: its preparation, its policy, and its execution. */
  const call = async (definition: RuntimeTool, args: RuntimeToolInput, context: Partial<ToolContext & DispatchedToolContext> = {}, registration = definition.name): Promise<ToolResult> => {
    const tool = session.tool(registration, definition, kernel)
    const whole = dispatchedToolContext({ executionCwd: root, ...projectFolders(root), userDataRoot: "/scratch/account", artifactScopeId: SESSION, retrievalSessionId: SESSION, scratchDir, readLedger, sessionId: SESSION, capabilityAccess: { available: () => true, admit: async ({ operation, required }) => ({ ok: true, grant: { ...defaultModuleState(), operation, required } }) }, ...context })
    const { toolUseId, parentToolUseId, modelRequestId = "request-1" } = whole
    inputs.set(toolUseId, {
      toolUseId, providerCallId: toolUseId, providerToolName: definition.name, toolName: definition.name, modelRequestId, input: args, inputBytes: 0, inputSha256: NO_TEXT.sha256, inputPreview: "",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
    })
    const readToolPath = createToolPathReader()
    const prepared = await tool.prepareAdmission?.(args, { ...whole, readToolPath }, whole.signal)
    const admitted = prepared?.repair?.input ?? args
    const refusal = await tool.executionPolicy?.(admitted, whole)
    return refusal === undefined ? await tool.execute(admitted, { ...whole, readToolPath }) : { content: refusal, outcome: "error" }
  }
  const bash = createBashDefinition({ ...bashExecution(), platform: "linux" })
  return { machine, session, registry, foregroundBashHold, held, stored, losses, scratchDir, call, bash: (args: RuntimeToolInput, context?: Partial<ToolContext & DispatchedToolContext>) => call(bash, { summary: "test", ...args }, context) }
}

type HomeInput = Parameters<typeof homeRuntime>[0]

/** A test whose machine reads or writes files. A machine has Linux paths, so it cannot use the disk of a Windows computer
 *  as its own, as `oneMachine` has it. `machine-paths.test.ts` proves the paths of a Windows computer on every platform. */
export const onSharedDisk = it.skipIf(process.platform === "win32")

/** One machine and the runtimes that reach it. Both computers have the disk of `root` here, so a test that needs a file on
 *  one of them alone names a place of its own. `close` ends the runtimes and the commands. */
export function oneMachine(root: string) {
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n")
  const ends: PromiseWithResolvers<OwnedExit>[] = []
  const probe = ownedSpawnProbe(() => {
    const end = Promise.withResolvers<OwnedExit>()
    ends.push(end)
    return makeMockOwnedProcess({ stdout: streamOf(""), exited: end.promise, terminate: async () => { end.resolve({ code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" }); return end.promise } })
  })
  let host: ToolHost = toolHost({ spawnOwned: probe.spawnOwned })
  const sockets = inMemorySockets(() => host)
  const runtimes: ReturnType<typeof homeRuntime>[] = []
  const home = (input: Partial<HomeInput> = {}) => {
    const runtime = homeRuntime({ root, openSocket: sockets.openSocket, ...input })
    runtimes.push(runtime)
    return runtime
  }
  const exit = (index: number, code = 0): void => { ends[index]?.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" }) }
  return {
    root, probe, sockets, home, exit,
    launched: () => probe.launches.length,
    useHost: (overrides: Partial<ToolHostDependencies> = {}) => { host = toolHost({ spawnOwned: probe.spawnOwned, ...overrides }) },
    close: () => {
      for (const { machine } of runtimes) machine.close()
      // A command that runs on is followed by timers, which reach the tests of other files.
      for (const index of ends.keys()) exit(index)
    },
  }
}

/** Waits for what other microtasks and short timers bring about. */
export async function eventually(what: string, holds: () => boolean): Promise<void> {
  for (let turn = 0; turn < 400; turn += 1) {
    if (holds()) return
    await new Promise((resolve) => { setTimeout(resolve, 5) })
  }
  throw new Error(`never: ${what}`)
}
