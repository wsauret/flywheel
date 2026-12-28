/** What one agent session has on this machine: its commands, the reads of its loops, and the records of its edits. An
 *  agent and the children that share its directory are sessions of one tool host (ARCH-SESSIONS-058). */

import { Redacted } from "effect"
import { mkdirSync } from "node:fs"
import { applyPatchDefinition } from "../../../agent-runtime/tools/edit/apply-patch.js"
import { editDefinition } from "../../../agent-runtime/tools/edit/edit.js"
import { writeFileDefinition } from "../../../agent-runtime/tools/edit/write-file.js"
import { writeDefinition } from "../../../agent-runtime/tools/edit/write.js"
import { createShellRuntime } from "../../../agent-runtime/background-execution/shell-runtime.js"
import { createBashDefinition } from "../../../agent-runtime/tools/bash/bash.js"
import type { LineRanker } from "../../../agent-runtime/tools/bash/execution/shell-runtime-types.js"
import { sharedProcessorClaims } from "../../../agent-runtime/tools/bash/execution/processor-claims.js"
import { fetchDefinition } from "../../../agent-runtime/tools/bash/fetch.js"
import { FileReadLedger } from "../../../agent-runtime/tools/files/file-read-ledger.js"
import { readFileDefinition } from "../../../agent-runtime/tools/read/read-file.js"
import { readDefinition, wholeFileReadDefinition } from "../../../agent-runtime/tools/read/read.js"
import { globFilesDefinition } from "../../../agent-runtime/tools/search/glob-files.js"
import { listDefinition } from "../../../agent-runtime/tools/search/list.js"
import { searchDefinition } from "../../../agent-runtime/tools/search/search.js"
import type { DispatchedToolContext, ReplyStream, RuntimeTool, ToolContext, ToolPathReader } from "../../../agent-runtime/tools/types.js"
import { createForegroundBashHoldController, type ForegroundBashReleaseReason } from "../../../session/control/background-work/foreground-bash-hold.js"
import { keepFirstRoot } from "../../../workspace-state/former-data-folder.js"
import type { AgentOptions, WireCall, WireEvent } from "../messages/values.js"
import { createSessionCommands, type SessionCommands } from "./session-commands.js"
import { createSessionRecords } from "./session-records.js"
import type { SuspendedTime } from "./suspended-time.js"

/** How many agent loops of a session keep what they read. A runtime that restarts begins a new loop. */
const KEPT_LOOPS = 16

/** The tools whose definition does not depend on the agent. The registrations of the project's computer name them. */
const FIXED_TOOLS: ReadonlyMap<string, RuntimeTool> = new Map([
  ["read_file", readFileDefinition], ["write", writeDefinition], ["write_file", writeFileDefinition],
  ["edit", editDefinition], ["apply_patch", applyPatchDefinition],
  ["search", searchDefinition], ["list", listDefinition], ["glob_files", globFilesDefinition],
  ["fetch.script", fetchDefinition],
])

export interface HostSessionDependencies {
  readonly sessionId: string
  readonly spawnOwned: NonNullable<ToolContext["spawnOwned"]>
  readonly suspended: SuspendedTime
  readonly post: (event: WireEvent) => void
  readonly tail: (toolUseId: string, text: string, identity?: { readonly parentToolUseId?: string; readonly modelRequestId?: string }) => void
  readonly rankLines: LineRanker
  readonly mask?: (text: string) => string
}

/** What a running call gives its tool besides the message of the call. */
interface CallSeams {
  readonly readToolPath: ToolPathReader
  readonly signal: AbortSignal
  readonly onOutput: (text: string) => void
  /** What the script sent beside the input. */
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly stream: ReplyStream
}

export interface HostSession {
  readonly commands: SessionCommands
  tool(registration: string, options: AgentOptions): RuntimeTool
  context(call: WireCall, seams: CallSeams): DispatchedToolContext
  /** Runs a bash call, from before its command can start until its result is known. */
  shellCall<Value>(call: WireCall, run: () => Promise<Value>): Promise<Value>
  /** Moves the command of a running bash call to the background, as it starts when it has not started yet. */
  release(toolUseId: string, reason: ForegroundBashReleaseReason): void
  /** Releases every bash call that runs, because the runtime that waited for it is gone, and settles once they all ended. */
  releaseAll(): Promise<void>
  /** Ends the commands of the session. */
  end(): Promise<void>
}

export function createHostSession(dependencies: HostSessionDependencies): HostSession {
  const { sessionId, spawnOwned, suspended, post, rankLines } = dependencies
  const commands = createSessionCommands(dependencies)
  const claims = { ...sharedProcessorClaims(), heldTime: () => suspended.ofCommand() }
  // Only the account service of a person's computer shares its processors between commands, so none is held here.
  const shell = createShellRuntime(commands.registry, { processorExempt: true, processorClaims: claims })
  /** The bash calls that run, by tool call. A call registers its hold only after its preparation and its policy, so a
   *  release that comes before waits here, and it ends with a call that never holds a command. */
  const shellCalls = new Map<string, { readonly ended: Promise<void>; released?: ForegroundBashReleaseReason }>()
  const hold = createForegroundBashHoldController((ids) => {
    for (const id of ids) {
      const reason = shellCalls.get(id)?.released
      // The hold is announced while it registers, and only a registered one can be released.
      if (reason !== undefined) queueMicrotask(() => { hold.release(id, reason) })
    }
  })
  const release = (toolUseId: string, reason: ForegroundBashReleaseReason): void => {
    if (hold.release(toolUseId, reason)) return
    const call = shellCalls.get(toolUseId)
    if (call) call.released = reason
  }
  const records = createSessionRecords(sessionId, post)
  const ledgers = new Map<string, FileReadLedger>()
  /** One bash tool for each set of options. */
  const shells = new Map<string, RuntimeTool>()

  const ledgerOf = (loopId: string): FileReadLedger => {
    const ledger = ledgers.get(loopId) ?? new FileReadLedger()
    ledgers.delete(loopId)
    ledgers.set(loopId, ledger)
    const oldest = ledgers.size > KEPT_LOOPS ? ledgers.keys().next().value : undefined
    if (oldest !== undefined) ledgers.delete(oldest)
    return ledger
  }

  const bash = (options: AgentOptions): RuntimeTool => {
    const key = JSON.stringify(options)
    const known = shells.get(key)
    if (known) return known
    const { readOnly, writeGuard, holdMs, backgroundRefusal, ranksLines } = options
    const tool = createBashDefinition({
      shell: shell.client, foregroundBashHold: hold, readOnly, writeGuard, totalYieldMs: holdMs, outlivesRuntime: true,
      ...(backgroundRefusal === undefined ? {} : { backgroundRefusal }),
      ...(ranksLines ? { rankLines } : {}),
      // The project's computer admitted the launch before it sent the call.
      admitBackground: async () => undefined,
    })
    shells.set(key, tool)
    return tool
  }

  return {
    commands,
    tool(registration, options) {
      if (registration === "bash") return bash(options)
      if (registration === "read") return options.wholeFileReads ? wholeFileReadDefinition : readDefinition
      const tool = FIXED_TOOLS.get(registration)
      if (!tool) throw new Error(`The tool host has no tool '${registration}'.`)
      return tool
    },
    context({ call, context }, { readToolPath, signal, onOutput, bytes, stream }) {
      const { loopId, capabilities, presentedNames, unattended, citesCommands, script, toolUseId = call, firstRoot, ...fields } = context
      if (firstRoot !== undefined) keepFirstRoot(context.stateDir, firstRoot)
      if (context.scratchDir !== undefined) mkdirSync(context.scratchDir, { recursive: true })
      const known = new Set(capabilities)
      const { writer, reader } = records.ofCall(context.toolUseId)
      return {
        ...fields,
        toolUseId, readToolPath, signal, spawnOwned,
        artifactScopeId: sessionId,
        retrievalSessionId: sessionId,
        readLedger: ledgerOf(loopId),
        sessionEventWriter: writer,
        projectionReader: reader,
        onExecutionOutput: onOutput,
        capabilities: (term) => known.has(term),
        toolNames: {
          logical: (name) => name,
          presented: (name) => name === "edit" ? presentedNames.edit : name === "read" ? presentedNames.read : name,
        },
        capabilityAccess: { available: () => false, admit: async ({ operation }) => ({ ok: false, missing: [], reason: `${operation} is decided on the project's computer` }), ...(unattended ? { unattended } : {}) },
        // Its presence makes each settled command name its call. The evidence itself is read from the session's store.
        ...(citesCommands ? { handoff: { onContent: () => {}, readCommandEvidence: async () => [] } } : {}),
        ...(script === undefined ? {} : { script: {
          ...(script.sends ? { data: { bytes, ...(script.headers ? { headers: Redacted.make(script.headers) } : {}) } } : {}),
          stream,
          recorded: Promise.resolve(undefined),
          outlives: () => {},
        } }),
        createNestedToolDispatchBatch: () => { throw new Error("A workspace tool makes no nested call.") },
        assistantCommitted: () => Promise.resolve(),
      }
    },
    async shellCall({ call, context: { toolUseId = call } }, run) {
      const { promise: ended, resolve } = Promise.withResolvers<void>()
      shellCalls.set(toolUseId, { ended })
      try { return await run() } finally {
        shellCalls.delete(toolUseId)
        resolve()
      }
    },
    release,
    async releaseAll() {
      const running = [...shellCalls]
      for (const [toolUseId] of running) release(toolUseId, "replacement")
      await Promise.all(running.map(([, { ended }]) => ended))
    },
    async end() {
      for (const processId of commands.registry.liveCommands().keys()) commands.stop(processId, "runtime")
      await shell.close()
    },
  }
}
