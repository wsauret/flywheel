/** The workspace tools of an agent on a cloud machine (ARCH-TOOLS-093). What a model reads of a tool stays. Its
 *  preparation, its policy, and its execution run in the tool host, where the files are, joined by one identity. */

import { homedir } from "node:os"
import { join } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { FLYWHEEL_DIR_NAME, isProjectStateDir, type ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { uniqueId } from "../../../../infra/substrate/facts/unique-id.js"
import { normalizeShellSummary } from "../../../../infra/substrate/output/tools/shell-summary.js"
import { isNestedToolCall } from "../../../../infra/substrate/runtime-facts/runtime-tool-records.js"
import { agentShell } from "../../../agent-runtime/request/module-services/agent-shell.js"
import { rankForegroundLines } from "../../../agent-runtime/tools/bash/execution/bash-output-tail.js"
import { refuseBackgroundWork } from "../../../agent-runtime/tools/bash/shell-environment.js"
import type { FileReadLedger } from "../../../agent-runtime/tools/files/file-read-ledger.js"
import { executePathBatch } from "../../../agent-runtime/tools/files/tool-paths.js"
import type { KernelToolDeps } from "../../../agent-runtime/tools/kernel-tool-deps.js"
import { readImage, wholeFileReadDefinition } from "../../../agent-runtime/tools/read/read.js"
import { splitPathAndSel } from "../../../agent-runtime/tools/read/read-selectors.js"
import type { DispatchedToolContext, RuntimeTool, RuntimeToolInput, ToolAdmissionContext, ToolContext, ToolPathReader, ToolResult } from "../../../agent-runtime/tools/types.js"
import type { ToolCallIdentity } from "../../../session/control/background-work/background-work-types.js"
import type { ForegroundBashHold } from "../../../session/control/background-work/foreground-bash-hold.js"
import { firstRootNow, movedDataPath } from "../../../workspace-state/former-data-folder.js"
import { asCrossed, headerRows, type AgentOptions, type CallContext, type WireCall } from "../messages/values.js"
import type { MachineConnection } from "./machine-connection.js"
import { AbortedOffline, type MachineCalls } from "./machine-calls.js"
import { FileNotSent, type MachineFiles } from "./machine-files.js"
import type { MachinePaths } from "./machine-paths.js"
import { replyBytes, type MachineResults } from "./machine-results.js"

/** The registrations that run where the files of the agent are. `reads`: a call that only reads can also read a file of
 *  this computer. `script`: only scripts call it, and they read its result as data. */
const WORKSPACE_TOOLS: ReadonlyMap<string, { readonly reads?: true; readonly script?: true }> = new Map([
  ["bash", {}], ["edit", {}], ["apply_patch", {}], ["write", {}], ["write_file", { script: true }], ["fetch.script", { script: true }],
  ["read", { reads: true }], ["read_file", { reads: true, script: true }], ["search", { reads: true }], ["list", { reads: true }], ["glob_files", { reads: true, script: true }],
])

/** Whether calls of a registration run on the machine. `writes`: they can change the agent's files. `script`: a script
 *  reads their results as data, so nothing may be added to them. */
export function workspaceTool(registrationId: string): { readonly writes: boolean; readonly script: boolean } | undefined {
  const kind = WORKSPACE_TOOLS.get(registrationId)
  return kind && { writes: kind.reads !== true && registrationId !== "fetch.script", script: kind.script === true }
}

/** The capability terms that the text of a workspace tool asks about. */
const TOOL_TERMS = ["bash", "read", "list", "search", "edit", "write"] as const

/** How often a call that waits for the connection says so. It also keeps the watchdog of the dispatcher from ending it. */
const WAITING_MS = 15_000
const WAITING = "Waiting for the connection to the cloud machine."

/** The one scoring of long output that an open shell call can ask of this computer, which spends the person's login. */
export interface OpenRanking {
  /** The command as the machine runs it, unless it runs in a private copy. */
  readonly command: string
  rank(lines: readonly string[]): Promise<readonly number[] | undefined>
}

export interface MachineToolsInput {
  readonly sessionId: string
  readonly calls: Pick<MachineCalls, "ask">
  readonly connection: Pick<MachineConnection, "send" | "connected">
  readonly files: Pick<MachineFiles, "locate" | "send" | "sendNamed">
  readonly paths: MachinePaths
  readonly stateDir: ProjectStateDir
  readonly results: MachineResults
  /** Settles once the session holds each change that the machine told of, and rejects with a change that it refused. */
  readonly recorded: () => Promise<void>
  /** The holds of the calls that run a command, by tool call. The entry of a command in the registry ends its hold. */
  readonly holds: Map<string, ForegroundBashHold>
  /** The shell calls that went to the machine, by tool call. Only one of them can have a command there. */
  readonly shellCalls: Map<string, ToolCallIdentity>
  /** The rankings that open calls did not use yet. */
  readonly rankings: Set<OpenRanking>
}

export interface MachineTools {
  /** The tool of one registration as calls of this session run it. A tool that needs no workspace comes back as it is. */
  tool(registrationId: string, tool: RuntimeTool, kernel: KernelToolDeps): RuntimeTool
  /** The image file at a path, as the read tool returns it. */
  readImage(path: string, context: Pick<ToolContext, "executionCwd">, folders: Pick<ToolContext, "projectRoot" | "userDataRoot">): Promise<ToolResult>
}

type Input = Readonly<RuntimeToolInput>
/** A path as the input spells it, with the file that it means. */
type Located = Awaited<ReturnType<MachineFiles["locate"]>> & { readonly named: string }

/** What the steps of one call share. */
interface Call {
  /** Its identity on the machine. */
  readonly id: string
  /** Where the files are that the agent's own input names. */
  places?: readonly Located[]
}

const isText = (value: unknown): value is string => typeof value === "string"
const pathOf = (registrationId: string, path: string): string => registrationId === "read" ? splitPathAndSel(path).path : path
/** A result with a note before its text. */
export const leadWith = (note: string, result: ToolResult): ToolResult => note === "" ? result
  : { ...result, content: typeof result.content === "string" ? `${note}\n${result.content}` : [{ type: "text", text: note }, ...result.content] }
const endWith = (note: string, result: ToolResult): ToolResult => ({ ...result, content: typeof result.content === "string" ? `${result.content}\n${note}` : [...result.content, { type: "text", text: note }] })

export function createMachineTools({ sessionId, calls, connection, files, paths, stateDir, results, recorded, holds, shellCalls, rankings }: MachineToolsInput): MachineTools {
  const stateDirThere = paths.toMachine(stateDir)
  if (!isProjectStateDir(stateDirThere)) throw new Error(`The data folder has no path on a cloud machine: ${stateDir}`)
  const loops = new WeakMap<FileReadLedger, string>()
  /** The preparation and the execution of a call share the reader of its paths, and its policy and its execution share
   *  the input. */
  const known = new WeakMap<ToolPathReader | Input, Call>()

  const callOf = (input: Input, reader: ToolPathReader | undefined): Call => {
    const call = (reader && known.get(reader)) ?? known.get(input) ?? { id: uniqueId() }
    if (reader) known.set(reader, call)
    known.set(input, call)
    return call
  }

  const loopOf = (ledger: FileReadLedger | undefined): string => {
    const id = (ledger && loops.get(ledger)) ?? uniqueId()
    if (ledger) loops.set(ledger, id)
    return id
  }

  const contextOf = (context: ToolAdmissionContext & Partial<DispatchedToolContext>, folders: Pick<ToolContext, "projectRoot" | "userDataRoot">): CallContext => {
    const { executionCwd, scratchDir, toolUseId, modelRequestId, parentToolUseId, outputByteBudget, capabilities, toolNames, capabilityAccess, handoff, script } = context
    return {
      sessionId, loopId: loopOf(context.readLedger),
      executionCwd: paths.toMachine(executionCwd), projectRoot: paths.toMachine(folders.projectRoot), stateDir: stateDirThere, userDataRoot: paths.toMachine(folders.userDataRoot),
      ...(scratchDir === undefined ? {} : { scratchDir: paths.toMachine(scratchDir) }),
      ...(toolUseId === undefined ? {} : { toolUseId }), ...(modelRequestId === undefined ? {} : { modelRequestId }),
      ...(parentToolUseId === undefined ? {} : { parentToolUseId }), ...(outputByteBudget === undefined ? {} : { outputByteBudget }),
      capabilities: TOOL_TERMS.filter((term) => capabilities?.(term) !== false),
      presentedNames: { edit: toolNames?.presented("edit") ?? "edit", read: toolNames?.presented("read") ?? "read" },
      unattended: capabilityAccess?.unattended === true,
      citesCommands: handoff?.readCommandEvidence !== undefined,
      ...(script === undefined ? {} : { script: { sends: script.data !== undefined, ...(script.data?.headers ? { headers: headerRows(script.data.headers) } : {}) } }),
    }
  }

  /** The input with the paths of the machine. */
  const inputToMachine = (registrationId: string, input: Input): RuntimeToolInput => {
    const path = (value: string): string => {
      const own = pathOf(registrationId, value)
      return paths.toMachine(own) + value.slice(own.length)
    }
    return {
      ...input,
      ...(isText(input["path"]) ? { path: path(input["path"]) } : Array.isArray(input["path"]) ? { path: input["path"].map((item: unknown) => isText(item) ? path(item) : item) } : {}),
      ...(registrationId === "bash" && isText(input["command"]) ? { command: paths.commandToMachine(input["command"]) } : {}),
      ...(registrationId === "bash" && isText(input["cwd"]) ? { cwd: paths.toMachine(input["cwd"]) } : {}),
      ...(registrationId === "apply_patch" && isText(input["input"]) ? { input: paths.patchToMachine(input["input"]) } : {}),
      ...(registrationId === "glob_files" && isText(input["pattern"]) ? { pattern: paths.toMachine(input["pattern"]) } : {}),
    }
  }

  /** An input that the machine repaired, with the paths of this computer. A patch keeps its own text. */
  const repairedInput = (registrationId: string, input: Input, repaired: Input): RuntimeToolInput => ({
    ...repaired,
    ...(isText(repaired["path"]) ? { path: paths.toHome(repaired["path"]) } : Array.isArray(repaired["path"]) ? { path: repaired["path"].map((item: unknown) => isText(item) ? paths.toHome(item) : item) } : {}),
    ...(registrationId === "apply_patch" ? { input: input["input"] } : {}),
  })

  /** Where the files are that a call names in its own path fields. The first step of the call locates them, for the
   *  agent's own input. A path that only the machine's repair of that input holds means the machine's file, so a machine
   *  never chooses which file of this computer is read or sent (ARCH-BOUNDARIES-018, ARCH-TOOLS-100). */
  const located = async (registrationId: string, input: Input, context: ToolAdmissionContext): Promise<readonly Located[]> => {
    const named = (registrationId === "apply_patch" && isText(input["input"]) ? [...input["input"].matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)].flatMap(([, path]) => path === undefined ? [] : [path])
      : registrationId === "bash" ? [] : [input["path"]].flat().filter(isText)).filter((path) => path !== "")
    const call = callOf(input, context.readToolPath)
    const { places } = call
    if (!places) {
      const found = await Promise.all(named.map(async (path) => ({ ...await files.locate(pathOf(registrationId, path), context), named: path })))
      call.places = found
      return found
    }
    return named.map((path) => {
      const file = pathOf(registrationId, path)
      const own = places.find((place) => [pathOf(registrationId, place.named), place.path].some((name) => paths.toMachine(name) === paths.toMachine(file)))
      return own ? { ...own, named: path } : { named: path, path: file, place: "machine" }
    })
  }

  /** A `~` in the input means the home directory of this computer, and not the one of the machine. A path in a former
   *  data folder of the project stays there, so the machine maps it and tells the agent as it does for every other one. */
  const withoutTilde = (registrationId: string, input: Input, places: readonly Located[], { projectRoot, userDataRoot }: ToolAdmissionContext): Input => {
    const absolute = (path: string): string => {
      const at = path.startsWith("~") ? places.find(({ named }) => named === path) : undefined
      if (at === undefined) return path
      const own = pathOf(registrationId, path)
      const written = join(homedir(), own.slice(1))
      const isFormer = projectRoot !== undefined && movedDataPath({ projectRoot, stateDir, userDataRoot }, written) !== undefined
      return (isFormer ? written : at.path) + path.slice(own.length)
    }
    const path = input["path"]
    if (isText(path)) return { ...input, path: absolute(path) }
    return Array.isArray(path) ? { ...input, path: path.map((item: unknown) => isText(item) ? absolute(item) : item) } : input
  }

  /** Sends the files of Flywheel's own that a call names. The answer is what the agent must know. */
  const sendFiles = async (registrationId: string, input: Input, places: readonly Located[], context: ToolAdmissionContext, signal: AbortSignal | undefined): Promise<readonly string[]> =>
    registrationId === "bash" && isText(input["command"])
      ? await files.sendNamed(input["command"], context.executionCwd, signal)
      : await files.send(places.flatMap(({ path, place }) => place === "sent" ? [path] : []), signal)

  const run = async (request: WireCall, context: DispatchedToolContext, hold: ForegroundBashHold | undefined): Promise<ToolResult> => {
    const { toolUseId, script, signal, onExecutionOutput, executionCwd } = context
    const id = uniqueId()
    const left = hold?.running()
    if (hold) {
      holds.set(toolUseId, hold)
      void hold.released.then((reason) => {
        if (holds.get(toolUseId) !== hold) return
        connection.send({ kind: "release", sessionId, toolUseId, reason })
        // Without a connection nobody can say when the machine moved the command. The next runtime takes it over.
        if (!connection.connected()) hold.cleanup()
      })
    }
    const stream = script?.stream
    const onCancel = (): void => {
      // The script let go of the request itself, so its end cuts nothing that it still waits for.
      script?.outlives([])
      connection.send({ kind: "cancel", of: id, reason: stream?.canceled.reason === "aborted" || stream?.canceled.reason === "too-large" ? stream.canceled.reason : "unread" })
    }
    stream?.canceled.addEventListener("abort", onCancel, { once: true })
    const waiting = setInterval(() => { if (!connection.connected()) onExecutionOutput?.(WAITING) }, WAITING_MS)
    try {
      const answered = await calls.ask({ kind: "execute", ...request }, script?.data?.bytes, {
        id, signal,
        onOutput: (text) => { onExecutionOutput?.(paths.textToHome(text)) },
        ...(stream ? { onHead: ({ value, bytes }) => {
          stream.open(results.read(value, bytes), async () => {
            const part = await calls.ask({ kind: "pull", of: id })
            return results.read(part.value, part.bytes)
          })
        } } : {}),
      })
      left?.()
      // The session holds each change before the agent hears of it.
      await recorded()
      const { value, bytes } = answered
      const refusal = WORKSPACE_TOOLS.get(request.tool)?.reads ? script?.reserveReply?.(replyBytes(answered)) : undefined
      if (refusal !== undefined) return { content: refusal, outcome: "error" }
      const result = results.read(value, bytes, request.tool === "read")
      return {
        ...(request.tool === "read" ? await results.withImages(result, executionCwd) : withoutImages(result)),
        ...(request.tool === "glob_files" && value.scriptValue !== undefined ? { scriptValue: JSON.parse(JSON.stringify(value.scriptValue), (_key, item: unknown) => isText(item) ? paths.toHome(item) : item) } : {}),
        ...(value.recordsWhenTaken ? { whenTaken: () => { connection.send({ kind: "taken", call: request.call }) } } : {}),
      }
    } catch (error) {
      if (error instanceof AbortedOffline) return { content: error.message, outcome: "interrupted" }
      throw error
    } finally {
      clearInterval(waiting)
      stream?.canceled.removeEventListener("abort", onCancel)
      holds.delete(toolUseId)
    }
  }

  return {
    tool(registrationId, tool, kernel) {
      const kind = WORKSPACE_TOOLS.get(registrationId)
      if (!kind) return tool
      const { prepareAdmission, executionPolicy } = tool
      const shell = agentShell(kernel)
      const optionsNow = async (): Promise<AgentOptions> => ({
        readOnly: shell.readOnly,
        writeGuard: await kernel.enforcedShellWriteGuard?.() ?? kernel.shellWriteGuard,
        wholeFileReads: tool === wholeFileReadDefinition,
        holdMs: shell.totalYieldMs,
        ...(shell.backgroundRefusal === undefined ? {} : { backgroundRefusal: shell.backgroundRefusal }),
        ranksLines: shell.rankLines !== undefined,
      })
      const requestOf = async (input: Input, context: ToolAdmissionContext & Partial<DispatchedToolContext>): Promise<WireCall> => {
        const folders = { projectRoot: context.projectRoot ?? context.executionCwd, userDataRoot: context.userDataRoot ?? kernel.userDataRoot }
        // Only such a call can name the data folder at the first root, and only it costs the look at the disk.
        const firstRoot = [input["path"], input["input"]].flat().some((text) => isText(text) && text.includes(FLYWHEEL_DIR_NAME)) ? await firstRootNow({ ...folders, stateDir }) : undefined
        return {
          call: callOf(input, context.readToolPath).id, tool: registrationId, input: asCrossed(inputToMachine(registrationId, input)),
          context: { ...contextOf(context, folders), ...(firstRoot === undefined ? {} : { firstRoot: firstRoot && paths.toMachine(firstRoot) }) }, options: await optionsNow(),
        }
      }
      const onComputer = (places: readonly Located[]): boolean => kind.reads === true && places.length > 0 && places.every(({ place }) => place === "computer")

      /** Only the lines come from the machine. It is not trusted to have masked or bounded them, so the shell's own rule
       *  applies here again (ARCH-TOOLS-072). */
      const openRanking = (command: string, input: Input, { retrievalSessionId, signal }: DispatchedToolContext): OpenRanking | undefined => {
        const { rankLines } = shell
        return rankLines && {
          command: paths.commandToMachine(command),
          rank: async (lines) => (await rankForegroundLines({
            rankLines, command, summary: normalizeShellSummary(input["summary"]), rawOutput: input["raw_output"] === true, sessionKey: retrievalSessionId, signal,
            foreground: { kind: "complete", text: lines.map((line) => `${line}\n`).join("") },
          }))?.scores,
        }
      }

      const execute = async (input: RuntimeToolInput, context: DispatchedToolContext): Promise<ToolResult> => {
        const places = await located(registrationId, input, context)
        if (onComputer(places)) {
          const result = await tool.execute(input, context)
          return kind.script ? result : leadWith(`[Read on the project's computer, because ${places.map(({ path }) => path).join(", ")} is outside the project directory. The cloud machine that runs your commands does not have it.]`, result)
        }
        const several = input["path"]
        if (kind.reads && Array.isArray(several) && several.every(isText) && places.some(({ place }) => place === "computer")) {
          return await executePathBatch(several, (path, share) => execute({ ...input, path }, { ...context, ...(Number.isFinite(share) ? { outputByteBudget: share } : {}) }), context.outputByteBudget)
        }
        if (registrationId === "bash" && (input["background"] === true || input["watch"] === true)) {
          const refusal = shell.backgroundRefusal === undefined ? await refuseBackgroundWork(context, "command") : undefined
          if (refusal !== undefined) return { content: refusal, outcome: "error" }
        }
        let notices: readonly string[]
        try { notices = await sendFiles(registrationId, input, places, context, context.signal) } catch (error) {
          if (error instanceof FileNotSent) return { content: error.message, outcome: "error" }
          throw error
        }
        const holdsCall = registrationId === "bash" && input["background"] !== true && input["watch"] !== true
        const hold = holdsCall ? kernel.foregroundBashHold?.register(context.toolUseId) : undefined
        const { toolUseId, parentToolUseId, modelRequestId } = context
        if (registrationId === "bash") shellCalls.set(toolUseId, { ...(parentToolUseId === undefined ? {} : { parentToolUseId }), ...(modelRequestId === undefined ? {} : { modelRequestId }) })
        const ranking = holdsCall && isText(input["command"]) && !isNestedToolCall(context) ? openRanking(input["command"], input, context) : undefined
        if (ranking) rankings.add(ranking)
        let result: ToolResult
        try {
          result = await run(await requestOf(withoutTilde(registrationId, input, places, context), context), context, hold)
        } finally {
          if (ranking) rankings.delete(ranking)
          // As at home, the row of a script's call shows it as running until the record of its result is stored.
          const stored = hold && context.script?.recorded
          if (stored) void stored.finally(() => { hold.cleanup() })
          else hold?.cleanup()
        }
        if (kind.script) return result
        const outside = kind.reads ? [] : places.filter(({ place }) => place === "computer")
        const noted = outside.length === 0 ? result : endWith(`[${outside.map(({ path }) => path).join(", ")} is outside the project directory, so your cloud machine has its own file at that path, or none. The file on the project's computer does not change.]`, result)
        return leadWith(notices.join("\n"), noted)
      }

      return {
        ...tool,
        ...(prepareAdmission === undefined ? {} : { prepareAdmission: async (input: Input, context: ToolAdmissionContext, signal?: AbortSignal) => {
          // The repairs of a shell command read no file.
          if (registrationId === "bash") return await prepareAdmission(input, context, signal)
          const places = await located(registrationId, input, context)
          if (onComputer(places)) return await prepareAdmission(input, context, signal)
          // The execution tells the agent of a file that cannot go to the machine.
          await sendFiles(registrationId, input, places, context, signal).catch((error: unknown) => { if (!(error instanceof FileNotSent)) throw error })
          const request = await requestOf(withoutTilde(registrationId, input, places, context), context)
          const { value: { reservedPaths, repair } } = await calls.ask({ kind: "prepare", ...request }, undefined, { signal })
          const repaired = repair && { input: repairedInput(registrationId, input, repair.input), notice: paths.textToHome(repair.notice) }
          if (repaired) known.set(repaired.input, callOf(input, context.readToolPath))
          return { ...(reservedPaths ? { reservedPaths: reservedPaths.map(paths.toHome) } : {}), ...(repaired ? { repair: repaired } : {}) }
        } }),
        ...(executionPolicy === undefined ? {} : { executionPolicy: async (input: Input, context: ToolContext) => {
          try {
            const { value: { refusal } } = await calls.ask({ kind: "policy", ...await requestOf(input, context) }, undefined, { signal: context.signal })
            return refusal === undefined ? undefined : paths.textToHome(refusal)
          } catch (error) {
            // A policy answers and never throws. What nobody could judge does not run.
            return errorMessage(error)
          }
        } }),
        execute,
      }
    },
    async readImage(path, context, folders) {
      const at = await files.locate(path, { ...context, projectRoot: folders.projectRoot })
      if (at.place === "computer") return await readImage(at.path, context.executionCwd)
      await files.send(at.place === "sent" ? [at.path] : [])
      const { value, bytes } = await calls.ask({ kind: "execute", call: uniqueId(), tool: "read", input: { path: paths.toMachine(at.path) }, context: contextOf(context, folders), options: { readOnly: true, writeGuard: true, wholeFileReads: false, holdMs: 0, ranksLines: false } })
      return await results.withImages(results.read(value, bytes), context.executionCwd)
    },
  }
}

/** Only the read tool returns images. */
function withoutImages(result: ToolResult): ToolResult {
  return typeof result.content === "string" ? result : { ...result, content: result.content.filter(({ type }) => type !== "image") }
}
