import { Option, Schema } from "effect"
import { Log } from "../../../../infra/diagnostics/log.js"
import { FileReadLedger } from "../../../agent-runtime/tools/files/file-read-ledger.js"
import { toolCallIdentity, type ContinuedWork, type DispatchedToolContext, type SavedWork } from "../../../agent-runtime/tools/types.js"
import { permittedTools, type CodeModeToolSet } from "../descriptors.js"
import { backgroundEnd } from "./script-call.js"
import { startScript, type ScriptHost } from "./script-run.js"
import { evidenceOf } from "./script-save.js"
import { FileEvidenceSchema, readScriptSnapshot } from "./script-snapshot.js"

const log = Log.create({ service: "code-mode" })
const decodeEvidence = Schema.decodeUnknownOption(FileEvidenceSchema)

const UNREADABLE = "this release cannot read its saved state"
const never = new Promise<never>(() => {})

/** Continues a saved script as background work, with the tools of its launch that its agent may still call
 *  (ARCH-TOOLS-091). The state waits for its share of the bytes of suspended scripts before it is loaded. */
export async function continueScript(work: SavedWork, context: DispatchedToolContext, tools: CodeModeToolSet, host: ScriptHost): Promise<ContinuedWork | { readonly refused: string } | undefined> {
  const { processId, toolUseId, startedAtMs, path, signal } = work
  const { limits } = host
  const evidence = Option.getOrUndefined(decodeEvidence(work.payload))
  if (evidence === undefined) return { refused: UNREADABLE }
  const startedAt = performance.now()
  const share = host.suspendedShare()
  let taken = false
  try {
    await share.acquire(Math.min(evidence.bytes, limits.maxSuspendedBytes), signal)
    const script = await readScriptSnapshot(path, processId, evidence, limits.maxSuspendedBytes)
    if ("unreadable" in script) return { refused: script.unreadable }
    // A stop that began leaves the row to the next build.
    if (signal.aborted || host.refusing() || !await work.claim()) return undefined
    taken = true
    const { header } = script
    const kept = { ...evidenceOf(header, script.state), bytes: evidence.bytes }
    // The script keeps its directory and the files that it saw, whatever the chat did since.
    const own = { executionCwd: header.cwd, readLedger: new FileReadLedger(header.reads) }
    const scriptContext: DispatchedToolContext = { ...context, ...own }
    const run = startScript({
      program: { ...work, ...script, share },
      timeoutMs: header.deadlineAtMs === undefined ? undefined : header.deadlineAtMs - startedAtMs,
      outputTokens: header.outputTokens,
      tools: permittedTools(tools, header),
      parentToolUseId: toolUseId,
      createBatch: (options) => context.createNestedToolDispatchBatch({ ...options, own }),
      context: scriptContext,
      confirmStart: true,
      emitOutput: (text) => context.backgroundTasks?.streamExecutionOutput(toolUseId, text, toolCallIdentity(context)),
      crosses: true,
    }, host)
    void run.started.then(() => {
      log.info("saved script continues", { toolUseId, processId, ...kept, ms: Math.round(performance.now() - startedAt) })
    })
    const ended = run.done.then(() => {}, () => {})
    const begun: ContinuedWork["begun"] = Promise.race([
      run.started.then(() => "goes on" as const),
      ended.then(() => run.saved() ? never : run.unreadable() ? { refused: UNREADABLE } : "ended" as const),
    ])
    return {
      begun,
      done: begun.then(async (how) => {
        const end = typeof how === "object" ? await never : await backgroundEnd(run, processId, scriptContext, toolUseId)
        return run.saved() ? await never : end
      }),
      stop: (message) => { run.stop(message) },
      script: run.progress,
      crossing: run.crossing(processId),
    }
  } finally {
    if (!taken) share.hold(0)
  }
}
