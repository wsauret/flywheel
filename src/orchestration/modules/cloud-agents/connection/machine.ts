/** A cloud machine as the runtime of the project's computer uses it: one connection, the sessions that work on the machine,
 *  and its files. The tool host answers from there (`../tool-host/`). */

import { join } from "node:path"
import type { MachineMemory } from "../../../../protocol/modules/cloud-agents.js"
import { SESSIONS_DIR } from "../../../../infra/platform/files/paths.js"
import type { RuntimePlatform } from "../../../agent-runtime/tools/bash/bash-script.js"
import { MAX_CALL_DATA_BYTES } from "../../../agent-runtime/tools/types.js"
import { MalformedMessage } from "../messages/envelope.js"
import { toAccessBytes, type MachineAccess } from "../messages/access.js"
import type { Answer, HostMessage, Request } from "../messages/messages.js"
import type { WireEvent } from "../messages/values.js"
import type { StartFiles } from "../messages/work-values.js"
import { createEvidencePaths, SAME_PATHS } from "./evidence-paths.js"
import { connectMachine, MachineLost, type MachineConnectionInput, type OpenedMachine } from "./machine-connection.js"
import { createMachineCalls, type Answered } from "./machine-calls.js"
import { createMachineFiles, type MachineFiles, type MachineFilesInput } from "./machine-files.js"
import { createMachinePaths, takesChange } from "./machine-paths.js"
import { createMachineScratch, type MachineScratch } from "./machine-scratch.js"
import { createMachineSession, type HostedSession, type MachineSession, type MachineSessionInput } from "./machine-session.js"
import type { ToolHostBundle } from "./tool-host-bundle.js"

export interface MachineInput extends Omit<MachineConnectionInput, "receive">, Pick<MachineFilesInput, "stateDir" | "workTree" | "skillPackages"> {
  readonly projectRoot: string
  readonly onMemory?: (memory: MachineMemory) => void
  /** The platform of this computer, for a test. */
  readonly platform?: RuntimePlatform
  /** The wait before an event that a session's store refused is offered again, for a test. */
  readonly offerAgainMs?: number
}

/** What a machine answers about its directories and files, with the paths of this computer. */
interface MachineDirectories extends Pick<MachineFiles, "read" | "save"> {
  directory(from: string, requested: string, label: string): Promise<string>
  /** `missingTail`: the part that does not exist yet stays as named, instead of a rejection. */
  canonicalPath(path: string, missingTail?: true): Promise<string>
  pathExists(path: string): Promise<boolean>
  fileExists(path: string): Promise<boolean>
  /** Rejects for a file over `maxBytes`. */
  readText(path: string, maxBytes?: number): Promise<string>
}

/** What brings a machine to a captured directory: the checkout, and the Git objects that its image lacks. */
export interface MachineFilesStart {
  readonly files: StartFiles
  readonly objects: { readonly kind: "bytes"; readonly pack: Uint8Array } | { readonly kind: "address"; readonly address: string; readonly sha256: string }
}

/** The agent's files on the machine as Git states, with the paths of this computer (ARCH-TOOLS-096). */
interface MachineWork {
  /** Brings the machine to a captured directory. Every other request waits there until this one ended. A setup script that
   *  failed does not reject: the files are in place, and the agent must learn of it. */
  start(start: MachineFilesStart, signal?: AbortSignal): Promise<Answered<Answer<"start">>>
  capture(request: Omit<Extract<Request, { kind: "capture" }>, "kind">, signal?: AbortSignal): Promise<Answered<Answer<"capture">>>
  merge(request: Omit<Extract<Request, { kind: "merge" }>, "kind">, pack: Uint8Array): Promise<Answered<Answer<"merge">>>
  leftovers(signal?: AbortSignal): Promise<Answered<Answer<"leftovers">>>
}

export interface Machine {
  /** Settles when the machine answered first. Rejects with the loss when it never does. */
  readonly opened: Promise<OpenedMachine>
  connected(): boolean
  /** Available only on the original connection, once setup is complete. */
  readonly installAccess: ((access: MachineAccess, signal: AbortSignal) => Promise<boolean>) | undefined
  readonly directories: MachineDirectories
  readonly work: MachineWork
  readonly scratch: MachineScratch
  /** The session of an agent that works on this machine, once for each session and runtime. */
  session(input: MachineSessionInput): MachineSession
  /** Puts another build of the tool host in place, from an address that the machine can reach, and settles once that
   *  build answers. Only before the first call of the machine (ARCH-TOOLS-093). */
  replaceToolHost(address: string, bundle: Pick<ToolHostBundle, "digest" | "sha256">): Promise<OpenedMachine>
  /** Tells that the provider confirmed the end of the machine, so its commands end here as lost (ARCH-RUNTIME-099). The
   *  caller owes it after a loss that leaves the machine alive: `malformed`, `version`, or `other-machine`. */
  ended(): void
  /** Lets the provider suspend the machine with its commands. Calls wait until `wake`. */
  rest(): void
  wake(): void
  /** Leaves the machine as it is. Its commands go on for the next runtime. */
  close(): void
}

export function openMachine(input: MachineInput): Machine {
  const { projectRoot, stateDir, workTree, skillPackages, lost, platform = process.platform, offerAgainMs = 1_000 } = input
  const paths = createMachinePaths([...new Set([projectRoot, stateDir, workTree, ...skillPackages])], platform)
  const evidence = platform === "win32" ? createEvidencePaths(paths.toHome) : SAME_PATHS
  const sessions = new Map<string, HostedSession>()
  /** What the machine told of sessions that this runtime did not open yet. */
  const early = new Map<string, { readonly event: WireEvent; readonly number: number }[]>()
  const synced = Promise.withResolvers<void>()
  // Only a session that takes the machine over waits for it.
  synced.promise.catch(() => {})
  let isSynced = false
  /** How the sessions here closed, for one that opens later. */
  let closed: { readonly cause: "lost" | "left"; readonly error: Error } | undefined

  const closeCalls = (error: Error): void => {
    calls.fail(error)
    synced.reject(error)
  }
  const closeSessions = (cause: "lost" | "left", error: Error): void => {
    closed = { cause, error }
    for (const session of sessions.values()) session.close(cause, error)
    closeCalls(error)
  }

  const take = (event: WireEvent, number: number): void => {
    const sessionId = event.kind === "facts" ? event.sessionId : event.command.sessionId
    const session = sessions.get(sessionId)
    if (session) session.take(event, number, !isSynced)
    else early.set(sessionId, [...early.get(sessionId) ?? [], { event, number }])
  }

  const receive = (message: HostMessage, bytes: Uint8Array<ArrayBuffer>): void => {
    if (calls.receive(message, bytes)) return
    switch (message.kind) {
      case "memory": input.onMemory?.(message.memory); return
      case "event": take(message.event, message.number); return
      case "tail": sessions.get(message.sessionId)?.tail(message); return
      case "rank": {
        const { id, sessionId } = message
        void (sessions.get(sessionId)?.rank(message) ?? Promise.resolve(undefined)).then((scores) => { connection.send({ kind: "ranked", id, ...(scores ? { scores } : {}) }) })
        return
      }
      // A tool host that replaced another one says it again.
      case "synced":
        isSynced = true
        synced.resolve()
        return
      default: throw new MalformedMessage("The tool host sent a message out of its place")
    }
  }

  const connection = connectMachine({ ...input, receive, lost: (loss: MachineLost) => {
    switch (loss.reason) {
      case "ended": case "restarted": closeSessions("lost", loss); break
      // Another runtime owns the machine now, and it takes the commands over.
      case "replaced": closeSessions("left", loss); break
      // The machine can still run, so its commands stay the work of their sessions until `ended`.
      case "other-machine": case "version": case "malformed": closeCalls(loss); break
    }
    lost(loss)
  } })
  const calls = createMachineCalls(connection)
  let started = false
  const installAccess = async (access: MachineAccess, signal: AbortSignal): Promise<boolean> => {
    try { return (await calls.ask({ kind: "access" }, toAccessBytes(access), { signal })).value.installed }
    catch (error) {
      signal.throwIfAborted()
      if (error instanceof MachineLost) throw error
      // The machine can quote a credential in a failure. Only its verdict may enter the launch record.
      return false
    }
  }
  const ask = async <Kind extends "directory" | "canonicalPath">(request: Extract<Request, { kind: Kind }>) => (await calls.ask(request)).value
  const files = createMachineFiles({ ask: calls.ask, paths, stateDir, workTree, skillPackages })
  const folders = { workTree, sessions: join(stateDir, SESSIONS_DIR) }
  const records = (path: string): boolean => takesChange(path, folders, platform)

  return {
    opened: connection.opened,
    connected: connection.connected,
    get installAccess() { return started && connection.acceptsAccess() ? installAccess : undefined },
    directories: {
      read: files.read,
      save: files.save,
      directory: async (from, requested, label) => paths.toHome((await ask({ kind: "directory", from: paths.toMachine(from), requested: paths.toMachine(requested), label })).path),
      canonicalPath: async (path, missingTail) => paths.toHome((await ask({ kind: "canonicalPath", path: paths.toMachine(path), ...(missingTail ? { missingTail } : {}) })).path),
      pathExists: async (path) => await files.kind(path) !== "absent",
      fileExists: async (path) => await files.kind(path) === "file",
      async readText(path, maxBytes = MAX_CALL_DATA_BYTES) {
        const { bytes, size } = await files.read(path, maxBytes)
        if (size > maxBytes) throw new Error(`${path} is ${size} bytes; maximum is ${maxBytes} bytes`)
        return new TextDecoder().decode(bytes)
      },
    },
    work: {
      start: async ({ files: { workTree: directory, ...wanted }, objects }, signal) => {
        const request = { kind: "start", files: { ...wanted, workTree: paths.toMachine(directory) } } as const
        const answer = objects.kind === "bytes" ? await calls.ask(request, objects.pack, { signal }) : await calls.ask({ ...request, objects: { address: objects.address, sha256: objects.sha256 } }, undefined, { signal })
        started = true
        return answer
      },
      capture: (request, signal) => calls.ask({ kind: "capture", ...request }, undefined, { signal }),
      merge: (request, pack) => calls.ask({ kind: "merge", ...request }, pack),
      async leftovers(signal) {
        const { value, bytes } = await calls.ask({ kind: "leftovers" }, undefined, { signal })
        return { bytes, value: { items: value.items.map((item) => item.kind === "worktree" || item.kind === "repository" ? { ...item, name: paths.toHome(item.name) } : item) } }
      },
    },
    scratch: createMachineScratch({ ask: calls.ask, paths, files, stateDir }),
    session(own) {
      if (sessions.has(own.sessionId)) throw new Error(`The session ${own.sessionId} is already open on this cloud machine.`)
      const hosted = createMachineSession(own, { calls, connection, files, paths, stateDir, evidence, records, synced: synced.promise, offerAgainMs })
      sessions.set(own.sessionId, hosted)
      for (const { event, number } of early.get(own.sessionId) ?? []) hosted.take(event, number, true)
      early.delete(own.sessionId)
      if (closed) hosted.close(closed.cause, closed.error)
      return { ...hosted.session, end: async () => {
        await hosted.session.end()
        sessions.delete(own.sessionId)
      } }
    },
    replaceToolHost: async (address, { digest, sha256 }) => await connection.restarts(calls.ask({ kind: "replace", address, sha256, digest })),
    rest: connection.rest,
    wake: connection.wake,
    ended() {
      connection.close()
      closeSessions("lost", new MachineLost("ended", "the machine ended"))
    },
    close() {
      connection.close()
      closeSessions("left", new Error("This runtime left the cloud machine."))
    },
  }
}
