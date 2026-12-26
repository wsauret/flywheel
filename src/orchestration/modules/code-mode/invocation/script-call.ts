import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { awaitWithAbortSignal, mergeAbortSignals } from "../../../../infra/timing/abort.js"
import { boundedExecutionOutputTail } from "../../../agent-runtime/tools/bash/execution/bash-output-tail.js"
import { runningScript, runningWorkFacts } from "../../../agent-runtime/tools/bash/execution/running-work-check.js"
import { refuseBackgroundWork } from "../../../agent-runtime/tools/bash/shell-environment.js"
import { recoverDroppedOutput } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { saveOutputImage } from "../../../agent-runtime/tools/results/output-breadcrumb.js"
import { toolCallIdentity, type CreateNestedToolDispatchBatch, type ToolContext, type ToolResult } from "../../../agent-runtime/tools/types.js"
import { formatDuration } from "../../../../protocol/client/format.js"
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js"
import type { BackgroundWorkResult } from "../../../session/control/background-work/background-work-types.js"
import { backgroundScriptMeta, SCRIPT_NOTICE_TAG } from "../../../session/control/background-work/background-scripts.js"
import type { CodeModeToolSet } from "../descriptors.js"
import type { CodeModeLimits } from "../limits.js"
import { parse as parseInputBlocks } from "../script/input-blocks.js"
import { parseCodemodeSource } from "../script/source.js"
import { resultText } from "./result-text.js"
import { RUNTIME_STOPS, startScript, type ScriptHost, type ScriptLaunch, type ScriptRun } from "./script-run.js"

const log = Log.create({ service: "code-mode" })

/** One call of the `code` tool, pinned to its request. */
export interface CodeModeInvocation {
  readonly source: string
  readonly tools: CodeModeToolSet
  readonly parentToolUseId: string
  readonly createBatch: CreateNestedToolDispatchBatch
  /** How long the script may hold its call. */
  readonly holdMs: number
}

/** Why a script left its call while it still runs: its launch asked, it held the call for the whole foreground hold, or a
 *  planned replacement stopped it, so that the next build continues it (ARCH-TOOLS-090). */
type Move = "requested" | "runtime_cap" | "replacement"

interface ScriptOptions {
  readonly program: ScriptLaunch["program"]
  /** The source without its options line and its input blocks. */
  readonly code: string
  readonly timeoutMs: number | undefined
  readonly outputTokens: number
  readonly background: boolean
}

/** A script's program and its options within the host's own output ceiling. A
 *  malformed input block or options line is the model's text for a script that did not start. */
function scriptOptions(source: string, limits: CodeModeLimits): ScriptOptions | { readonly refusal: string } {
  try {
    // The text of a block can hold a line that looks like an options line.
    const blocks = parseInputBlocks(source)
    if (!blocks.ok) return { refusal: blocks.error.message }
    const { inputs, collision } = blocks
    const { code, options } = parseCodemodeSource(blocks.code)
    return {
      code,
      program: { source: code, ...(inputs ? { inputs } : {}), ...(collision ? { collision } : {}) },
      timeoutMs: options.timeoutMs,
      outputTokens: Math.min(options.maxOutputTokens ?? limits.defaultOutputTokens, limits.maxOutputTokens),
      background: options.background === true,
    }
  } catch (error) {
    return { refusal: errorMessage(error) }
  }
}

/** Runs one call of the `code` tool: it holds the call until the script ends, its turn aborts, or the foreground hold
 *  ends, and then leaves the script with the session's background registry (ARCH-TOOLS-080). */
export async function callScript(invocation: CodeModeInvocation, context: ToolContext, host: ScriptHost): Promise<ToolResult> {
  if (host.refusing()) return { outcome: "error", content: RUNTIME_STOPS }
  const { limits } = host
  const { holdMs, parentToolUseId } = invocation
  const registry = context.backgroundTasks
  const options = scriptOptions(invocation.source, limits)
  const refusal = "refusal" in options ? options.refusal : options.background ? await backgroundRefusal(context) : undefined
  if ("refusal" in options || refusal !== undefined) {
    const { text, ...recovery } = resultText({ failure: redactSecrets(`${refusal}\n\nThe script did not start.`) }, undefined, "error", { outputTokens: limits.defaultOutputTokens, diagnosticTokens: limits.maxDiagnosticTokens })
    return { outcome: "error", content: text, ...recovery }
  }
  const callSignal = mergeAbortSignals(context.signal, host.closed)
  // Each script of a request sees the values of the one before. A script that waits for it holds no slot, and its own
  // hold starts after it.
  if (context.earlierCallsEnded) await awaitWithAbortSignal(context.earlierCallsEnded(), callSignal)
  callSignal.throwIfAborted()

  const identity = toolCallIdentity(context)
  const run = startScript({
    program: options.program,
    // Without a registry nothing can own the script after the hold, so the hold is its deadline.
    timeoutMs: registry ? options.timeoutMs : Math.min(options.timeoutMs ?? holdMs, holdMs),
    outputTokens: options.outputTokens,
    tools: invocation.tools,
    parentToolUseId,
    createBatch: invocation.createBatch,
    context,
    confirmStart: options.background,
    crosses: registry !== undefined,
    // The registry's live channel outlives the turn, as for a shell command.
    emitOutput: (text) => { if (registry) registry.streamExecutionOutput(parentToolUseId, text, identity); else context.onExecutionOutput?.(text) },
  }, host)
  const onAbort = (): void => run.stop("Execution was interrupted by the user.")
  context.signal?.addEventListener("abort", onAbort, { once: true })
  const left = Promise.withResolvers<Move>()
  // A script that its launch starts in the background leaves its call only once it starts, so an error before that is
  // the result of the call, however long the script waits for a Worker.
  if (options.background) void run.started.then(() => left.resolve("requested"))
  void run.stopped.then(() => left.resolve("replacement"))
  const cap = registry && !options.background ? setTimeout(() => left.resolve("runtime_cap"), holdMs) : undefined
  let receipt: Promise<ToolResult>
  try {
    const move = await Promise.race([run.done.then(() => undefined), left.promise])
    // The turn's abort can stop the script until the step that registers it. A script that ended first, or that the turn
    // stopped, belongs to its call.
    if (move === undefined || !registry || !run.moveToBackground()) return await run.done
    receipt = trackScript({ run, move, options, limits, registry, context, parentToolUseId })
  } finally {
    clearTimeout(cap)
    context.signal?.removeEventListener("abort", onAbort)
  }
  return await receipt
}

async function backgroundRefusal(context: ToolContext): Promise<string | undefined> {
  if (!context.backgroundTasks) return "This agent cannot run a script in the background. Run it without `\"background\": true`."
  return await refuseBackgroundWork(context, "script")
}

/** Registers a running script with its session, which owns it from here on, and answers its call with a receipt. */
async function trackScript({ run, move, options, limits, registry, context, parentToolUseId }: {
  readonly run: ScriptRun
  readonly move: Move
  readonly options: ScriptOptions
  readonly limits: CodeModeLimits
  readonly registry: BackgroundWorkRegistry
  readonly context: ToolContext
  readonly parentToolUseId: string
}): Promise<ToolResult> {
  const { startedAtMs } = run
  const meta = backgroundScriptMeta({ code: options.code, toolUseId: parentToolUseId, ...toolCallIdentity(context) })
  registry.track({
    done: backgroundEnd(run, meta.id, context, parentToolUseId),
    meta,
    startedAtMs,
    script: () => run.progress,
    crossing: run.crossing(meta.id),
    kill: { run: (source) => run.stop(source === "runtime" ? "The script ended because Flywheel closed or restarted its session." : "The script was stopped before it ended.") },
  })
  const durationMs = Date.now() - startedAtMs
  log.info("script moved to the background", { toolUseId: parentToolUseId, processId: meta.id, reason: move, heldMs: durationMs })
  const { timeoutMs } = options
  const runningMs = Math.max(0, limits.activeMs - run.usage().activeMs)
  if (move === "replacement") return {
    outcome: "ok",
    content: `The script is still running and moved to managed process ${meta.id} because the runtime was replaced. A ${SCRIPT_NOTICE_TAG} with its result will arrive. Do not run it again.`,
    details: { background: true, targetName: meta.description, durationMs, releaseReason: move },
  }
  return {
    outcome: "ok",
    content: [
      move === "requested" ? `The script runs in the background as process ${meta.id}.` : `The script reached the foreground limit and continues in the background as process ${meta.id}. It ends as failed after ${formatDuration(runningMs)} more of running time; a long wait on its calls does not count.${timeoutMs === undefined ? "" : ` Its timeout ends it in ${formatDuration(Math.max(0, timeoutMs - durationMs))}.`}`,
      `Its result arrives by itself in a ${SCRIPT_NOTICE_TAG} when it ends. Do not poll, sleep, or run it again.`,
      "It saves no variables and no store() values.",
      `It keeps this session working until it ends or you stop it with process action stop and process_id ${meta.id}.`,
      ...(move === "runtime_cap" ? [await runningWorkFacts([runningScript({ id: meta.id, description: meta.description, startedAtMs }, run.progress)])] : []),
    ].join("\n"),
    details: { background: true, targetName: meta.description, durationMs, ...(move === "requested" ? {} : { releaseReason: move }) },
  }
}

/** The end of a background script, as its one notice states it: the text that its call would have returned, with each
 *  image and the uncut output as files. */
export async function backgroundEnd(run: ScriptRun, processId: string, context: ToolContext, toolUseId: string): Promise<BackgroundWorkResult> {
  const record = (outcome: string): void => {
    if (run.saved()) return
    log.info("background script ended", { toolUseId, processId, outcome, wallMs: Date.now() - run.startedAtMs, ...run.usage() })
  }
  try {
    const result = await recoverDroppedOutput("code", await run.done, context)
    const parts = typeof result.content === "string" ? [{ type: "text" as const, text: result.content }] : result.content
    const images = parts.flatMap((part) => part.type === "image" ? [saveOutputImage(part, "code", context.projectRoot, context.artifactScopeId)] : [])
    const content = [
      ...parts.flatMap((part) => part.type === "text" ? [part.text] : []),
      ...images.map((path) => path === null ? "[An image could not be saved to disk]" : `[Image saved to ${path}]`),
    ].join("\n")
    record(result.outcome)
    return { status: result.outcome === "ok" ? "completed" : "failed", content, executionOutputTail: boundedExecutionOutputTail(content) }
  } catch (error) {
    // The store refused a fact of a nested call. No call waits for the refusal any more, so the notice states it.
    record("failed")
    const content = errorMessage(error)
    return { status: "failed", content, executionOutputTail: content }
  }
}
