import { Effect } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import type { SavedWork, ToolContext } from "../../../agent-runtime/tools/types.js"
import type { CrossingWork } from "../../../session/control/saved-work.js"
import { launchTools, type CodeModeToolSet } from "../descriptors.js"
import type { CodeModeLimits } from "../limits.js"
import { ranCalls, type ExecuteCall } from "../script/script-calls.js"
import type { LogMirror } from "./log-mirror.js"
import type { createBridge } from "./script-bridge.js"
import { writeScriptSnapshot, type SavedScriptFile, type SnapshotHeader } from "./script-snapshot.js"
import type { StopDeadline } from "./stop-deadline.js"
import type { SuspendedShare } from "./suspended-bytes.js"

const log = Log.create({ service: "code-mode" })

/** A script that an earlier build saved, as this build takes it up. `share` holds the bytes of its state. */
export interface SavedScript extends SavedWork, SavedScriptFile {
  readonly share: SuspendedShare
}

/** What a planned replacement finds of a script: its whole state, or why there is none to save. */
export type Left = { readonly state: Uint8Array<ArrayBuffer> } | { readonly unsaved: string }

/** What the stopped script is made of when its session saves it. */
interface StoppedScript {
  readonly left: Left
  readonly batch: NestedToolDispatchBatch
  readonly bridge: ReturnType<typeof createBridge>
  readonly logs: LogMirror
  readonly calls: readonly ExecuteCall[]
  readonly toolState: ToolStateSnapshot
  readonly activeMs: number
}

interface SaveRequest {
  readonly processId: string
  readonly path: string
  readonly write: Parameters<CrossingWork["save"]>[1]
  /** Hears whether the script was saved. */
  readonly answer: (saved: boolean) => void
}

/** Saves one stopped script to its private file when its session asks (ARCH-TOOLS-090). */
export function createScriptSave({ context, limits, tools, outputTokens, deadlineAtMs, toolUseId }: {
  readonly context: ToolContext
  readonly limits: CodeModeLimits
  readonly tools: CodeModeToolSet
  readonly outputTokens: number
  readonly deadlineAtMs: number | undefined
  readonly toolUseId: string
}) {
  const requested = Promise.withResolvers<SaveRequest>()
  let outcome: "saved" | "refused" | undefined

  /** Writes the file and then the row, within the deadline of the stop. */
  const persist = async ({ processId, path, write }: SaveRequest, state: Uint8Array<ArrayBuffer>, { batch, bridge, logs, calls, toolState, activeMs }: StoppedScript, stop: StopDeadline): Promise<void> => {
    const startedAt = performance.now()
    bridge.keepAnswers()
    await stop.wait(Effect.runPromise(batch.close({ leaveChildren: true })))
    const { data, ...open } = bridge.save()
    const header: SnapshotHeader = {
      processId, cwd: context.executionCwd, ...launchTools(tools), outputTokens, toolState, ...open, output: logs.state(), calls,
      reads: [...context.readLedger?.records ?? []],
      nextCall: batch.nextCall(), activeMs: Math.round(activeMs), stateBytes: state.byteLength, ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
    }
    const payload = await writeScriptSnapshot(path, { header, state, data }, { maxBytes: limits.maxSuspendedBytes, signal: stop.signal })
    await write({
      account: ["It saved no variables and no store() values.", ranCalls(calls, "cut").join("\n").trim()].filter((part) => part !== "").join("\n\n"),
      children: open.waiting.flatMap(({ state: call }) => call.kind === "child" ? [{ toolUseId: call.toolUseId, sessionId: call.sessionId }] : []),
      commands: open.waiting.flatMap(({ state: call }) => call.kind === "command" ? [call.processId] : []),
      payload,
    }, stop.signal)
    outcome = "saved"
    log.info("script saved for the next build", { toolUseId, processId, ...evidenceOf(header, state), bytes: payload.bytes, ms: Math.round(performance.now() - startedAt) })
  }
  return {
    /** Settles once the session asks for the save. */
    requested: requested.promise,
    outcome: () => outcome,
    /** Asks for the save. False once `over` settles without one. */
    async ask(processId: string, path: string, write: SaveRequest["write"], over: Promise<unknown>): Promise<boolean> {
      const answer = Promise.withResolvers<boolean>()
      requested.resolve({ processId, path, write, answer: answer.resolve })
      return await Promise.race([answer.promise, over.then(() => outcome === "saved")])
    },
    /** Answers the request. Gives the reason when the script cannot be saved. */
    async write(request: SaveRequest, stopped: StoppedScript, stop: StopDeadline): Promise<string | undefined> {
      let reason = ""
      if ("unsaved" in stopped.left) {
        // The report names the commands that go on, so each call that the runtime just released settles first.
        await stop.wait(stopped.bridge.commandsLeft())
        reason = stopped.left.unsaved
      } else {
        try {
          await awaitWithAbortSignal(persist(request, stopped.left.state, stopped, stop), stop.signal)
        } catch (error) {
          reason = errorMessage(error)
        }
        if (outcome === "saved") {
          request.answer(true)
          return undefined
        }
      }
      outcome = "refused"
      request.answer(false)
      return reason
    },
  }
}

/** What a record says of a saved script: sizes and counts, never a name or a text. */
export function evidenceOf({ waiting, nextCall, activeMs }: SnapshotHeader, state: Uint8Array) {
  const calls: { [kind: string]: number } = {}
  for (const { state: { kind } } of waiting) calls[kind] = (calls[kind] ?? 0) + 1
  // A state starts with its header, which names the engine build that wrote it.
  const engine = /"build":"([^"]+)"/.exec(new TextDecoder().decode(state.subarray(0, 512)))?.[1] ?? "unknown"
  return { engine, calls, nextCall, activeMs }
}
