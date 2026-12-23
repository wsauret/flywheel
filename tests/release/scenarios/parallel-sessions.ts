/** Many sessions streaming at once. A loopback OpenAI-compatible provider
 *  streams text and a cheap bash call into every session without pause, so
 *  the executor carries the load a person sees with dozens of agents working
 *  in parallel. While it does, one protocol client polls the queries a
 *  foreground TUI issues (status for every session, the transcript tail of
 *  one) and the scenario reads the executor's own event-loop stall records.
 *  The metrics are the runtime's fairness under that load: how often and how
 *  long its loop stalls, and how long a client waits for an answer.
 *
 *  Every tool call's arguments stream in small pieces, as a real provider
 *  sends them, and every other call writes a file, so edit previews stream
 *  too. The output byte metrics bound what the wire carries per model request and in its largest patch: a live value that re-sent its whole
 *  accumulated state per piece would multiply both (ARCH-PROTOCOL-056). */

import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { RuntimeClient } from "../../../src/protocol/runtime/app-service-types.js"
import { readDebugLogRecords } from "../lib/debug-log-reader.js"
import { registerProject, startIsolatedServe, waitFor, writeAccountConfig, type IsolatedServe } from "../lib/isolated-serve.js"
import { followOutput } from "../lib/follow-output.js"
import { percentile, type MetricValues } from "../lib/metrics.js"
import type { ScenarioContext, ScenarioResult } from "./scenario-context.js"

const SESSION_COUNT = 40
const MEASURE_MS = 45_000
const POLL_INTERVAL_MS = 250
const MODEL = "load-model"
/** One response streams this many text chunks at this cadence, then one bash
 *  call, so a session spends most of its time in the stream and spawns a
 *  process about every three seconds, the shape of an agent at work. */
const CHUNKS_PER_RESPONSE = 120
const CHUNK_INTERVAL_MS = 25
const CHUNK_TEXT = "streamed words arrive in order and the transcript grows "
/** Tool arguments stream in this many pieces, one per chunk interval. */
const ARGUMENT_PIECES = 60
/** What every other call writes: a small source file. */
const WRITTEN_FILE = Array.from({ length: 120 }, (_, line) => `export const value${line} = ${line} // a written line of the fixture\n`).join("")
/** Each bash call prints this many bytes: a file listing or a test summary, not a one-word echo. */
const TOOL_OUTPUT_BYTES = 16 * 1024

interface JsonRecord { [key: string]: unknown }
interface OutputFrameEvidence {
  timestamp: number
  sessionId: string | undefined
  bytes: number
  operations: { kind: string; blockId: string; blockKind?: string; bytes: number }[]
  streamingOperations: { kind: string; bytes: number; textBytes?: number; edits?: { kind: string; textBytes: number }[] }[]
}

function sse(data: JsonRecord): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

function completionChunk(delta: JsonRecord, finishReason: string | null = null): string {
  return sse({ id: "load-response", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, finish_reason: finishReason }] })
}

/** One tool call the loopback provider streams: its id, tool, and argument JSON. */
interface FixtureToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: string
}

/** The tool call that ends a response: a file write and a bash call in turn. */
function toolCall(requestIndex: number): FixtureToolCall {
  if (requestIndex % 2 === 0) {
    return { id: `write-${requestIndex}`, name: "write", arguments: JSON.stringify({ path: `notes/written-${requestIndex}.ts`, content: WRITTEN_FILE }) }
  }
  return { id: `bash-${requestIndex}`, name: "bash", arguments: JSON.stringify({ command: `head -c ${TOOL_OUTPUT_BYTES} /dev/zero | tr "\\0" x` }) }
}

/** One tool call, its arguments in pieces the way a provider streams them. */
async function streamToolCall(controller: ReadableStreamDefaultController<Uint8Array>, encoder: TextEncoder, call: FixtureToolCall, stopped: () => boolean): Promise<void> {
  controller.enqueue(encoder.encode(completionChunk({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] })))
  const piece = Math.ceil(call.arguments.length / ARGUMENT_PIECES)
  for (let offset = 0; offset < call.arguments.length && !stopped(); offset += piece) {
    controller.enqueue(encoder.encode(completionChunk({ tool_calls: [{ index: 0, function: { arguments: call.arguments.slice(offset, offset + piece) } }] })))
    await Bun.sleep(CHUNK_INTERVAL_MS)
  }
}

/** The loopback provider. Every request streams the same long response and
 *  ends in a tool call, so the runner immediately asks again with the tool
 *  result: a session runs until the scenario stops the server. */
function startProvider() {
  let requests = 0
  let stopped = false
  const encoder = new TextEncoder()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: MODEL, object: "model", created: 0, owned_by: "fixture" }] })
      }
      requests += 1
      const call = toolCall(requests)
      return new Response(new ReadableStream({
        async start(controller) {
          for (let index = 0; index < CHUNKS_PER_RESPONSE; index += 1) {
            if (stopped) break
            controller.enqueue(encoder.encode(completionChunk({ content: CHUNK_TEXT })))
            await Bun.sleep(CHUNK_INTERVAL_MS)
          }
          if (!stopped) await streamToolCall(controller, encoder, call, () => stopped)
          if (!stopped) {
            controller.enqueue(encoder.encode(completionChunk({}, "tool_calls")))
            controller.enqueue(encoder.encode(sse({ id: "load-response", object: "chat.completion.chunk", model: MODEL, choices: [], usage: { prompt_tokens: 400, completion_tokens: CHUNKS_PER_RESPONSE * 10, total_tokens: 400 + CHUNKS_PER_RESPONSE * 10 } })))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          }
          controller.close()
        },
      }), { headers: { "content-type": "text/event-stream" } })
    },
  })
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests: () => requests,
    stop() {
      stopped = true
      server.stop(true)
    },
  }
}

interface LatencySamples {
  readonly durationsMs: number[]
  failures: number
}

async function timed<T>(samples: LatencySamples, run: () => Promise<T>): Promise<void> {
  const started = performance.now()
  try {
    await run()
    samples.durationsMs.push(performance.now() - started)
  } catch {
    samples.failures += 1
  }
}

/** Measures the candidate only: its metrics are absolute ceilings on runtime fairness. */
export async function runParallelSessionsScenario(context: ScenarioContext): Promise<ScenarioResult> {
  const failures: string[] = []
  const metrics: MetricValues = {}
  const accountHome = context.workDir
  const userDataRoot = join(accountHome, ".flywheel")
  const projectRoot = join(accountHome, "projects", "load")
  mkdirSync(join(projectRoot, ".git"), { recursive: true })
  mkdirSync(userDataRoot, { recursive: true, mode: 0o700 })

  const provider = startProvider()
  await writeAccountConfig(userDataRoot, { baseUrl: provider.baseUrl, models: [MODEL] })
  const project = await registerProject(userDataRoot, projectRoot, "load")

  let serve: IsolatedServe | undefined
  let client: RuntimeClient | undefined
  const { timeline } = context
  try {
    serve = await startIsolatedServe(context, { accountHome, projectRoot })
    const attached = await serve.openProject(project)
    client = attached
    // A foreground TUI holds the patch stream open; the runtime publishes every
    // session change to it, and that publication is part of the measured load.
    // Output patches are measured as the bytes they cost on the wire.
    let outputBytes = 0
    let maxOutputPatchBytes = 0
    let largestOutputFrame: OutputFrameEvidence | undefined
    let measuring = false
    const unsubscribe = attached.subscribe((event) => {
      if (!measuring || event.type !== "patch" || event.patch.cursor.domain !== "output") return
      const bytes = new TextEncoder().encode(JSON.stringify(event.patch)).byteLength
      outputBytes += bytes
      if (bytes > maxOutputPatchBytes && event.patch.payload.kind === "output.delta") {
        largestOutputFrame = {
          timestamp: Date.now(), bytes,
          sessionId: event.patch.cursor.scope === "session" ? event.patch.cursor.sessionId : undefined,
          operations: event.patch.payload.delta.blocks.map((op) => ({
            kind: op.kind, blockId: op.blockId,
            ...("block" in op ? { blockKind: op.block.kind } : {}),
            bytes: new TextEncoder().encode(JSON.stringify(op)).byteLength,
          })),
          streamingOperations: (event.patch.payload.delta.streamingToolTextOps ?? []).map((op) => ({
            kind: op.kind, bytes: Buffer.byteLength(JSON.stringify(op)),
            ...(op.kind === "set" && typeof op.entry.content === "string" ? { textBytes: Buffer.byteLength(op.entry.content) } : {}),
            ...(op.kind === "edit" ? { edits: op.edits.map((edit) => ({
              kind: edit.kind,
              textBytes: edit.kind === "append" || edit.kind === "window" ? Buffer.byteLength(edit.text)
                : edit.kind === "assign" && typeof edit.value === "string" ? Buffer.byteLength(edit.value) : 0,
            })) } : {}),
          })),
        }
      }
      maxOutputPatchBytes = Math.max(maxOutputPatchBytes, bytes)
    })

    const sessionIds = await timeline.time("open-sessions", async () => {
      const ids: string[] = []
      for (let index = 0; index < SESSION_COUNT; index += 1) {
        const result = await attached.dispatch({ type: "chat.open", initialMessage: `Session ${index + 1}: keep working.` })
        if (!result.ok || result.sessionId === undefined) throw new Error(`chat.open ${index + 1} failed: ${"error" in result ? result.error : "no session id"}`)
        ids.push(result.sessionId)
      }
      return ids
    })
    // The poll reads every session's tail in turn, as a person who moves
    // through tabs that each stay open, so every session's live output is
    // watched and its patches are part of the measured load.
    const stopWatching = followOutput(attached, sessionIds)
    await timeline.time("ramp", () => waitFor("every session to reach the provider", () => provider.requests() >= SESSION_COUNT ? true : undefined))

    const status: LatencySamples = { durationsMs: [], failures: 0 }
    const outputWindow: LatencySamples = { durationsMs: [], failures: 0 }
    const requestsBefore = provider.requests()
    const startedAt = Date.now()
    measuring = true
    await timeline.time("measure", async () => {
      for (let tick = 0; Date.now() - startedAt < MEASURE_MS; tick += 1) {
        const sessionId = sessionIds[tick % sessionIds.length]!
        await Promise.all([
          timed(status, () => attached.query({ type: "statusSnapshot", sessionIds })),
          timed(outputWindow, () => attached.query({ type: "outputWindow", sessionId, request: { range: { anchor: { kind: "tail" }, maxBlocks: 200, maxBytes: 256 * 1024 } } })),
        ])
        await Bun.sleep(POLL_INTERVAL_MS)
      }
    })
    const endedAt = Date.now()
    stopWatching()
    measuring = false
    const requestsServed = provider.requests() - requestsBefore

    const stalls = readDebugLogRecords(projectRoot)
      .filter((record) => record.payload?.service === "event-loop-lag" && record.payload.message === "event loop stall observed" && record.ts >= startedAt && record.ts <= endedAt)
      .map((record) => record.payload?.lagMs)
      .filter((lagMs): lagMs is number => typeof lagMs === "number")
    metrics["parallelSessions.sessions"] = SESSION_COUNT
    metrics["parallelSessions.providerRequests"] = requestsServed
    metrics["parallelSessions.stallCount"] = stalls.length
    metrics["parallelSessions.maxStallMs"] = stalls.length === 0 ? 0 : Math.max(...stalls)
    metrics["parallelSessions.stalledPct"] = (100 * stalls.reduce((sum, lagMs) => sum + lagMs, 0)) / (endedAt - startedAt)
    for (const [name, samples] of [["statusSnapshot", status], ["outputWindow", outputWindow]] as const) {
      if (samples.durationsMs.length === 0) {
        failures.push(`no ${name} query was answered during the window`)
        continue
      }
      metrics[`parallelSessions.${name}P50Ms`] = percentile(samples.durationsMs, 50)
      metrics[`parallelSessions.${name}P95Ms`] = percentile(samples.durationsMs, 95)
    }
    metrics["parallelSessions.queryFailures"] = status.failures + outputWindow.failures
    metrics["parallelSessions.outputKbPerRequest"] = requestsServed === 0 ? 0 : outputBytes / 1024 / requestsServed
    metrics["parallelSessions.maxOutputPatchKb"] = maxOutputPatchBytes / 1024
    if (requestsServed < SESSION_COUNT) failures.push(`provider served ${requestsServed} requests during the window; ${SESSION_COUNT} sessions should each have asked at least once`)
    writeFileSync(join(context.evidenceDir, "latencies.json"), JSON.stringify({ status, outputWindow, stalls, largestOutputFrame }, null, 2))
    unsubscribe()
  } catch (error) {
    failures.push(`parallel sessions: ${String(error)}`)
  } finally {
    // The provider stops first so no session can start another turn while the
    // service drains; a request that is mid-stream ends with the connection.
    provider.stop()
    if (client) await client.close().catch(() => {})
    if (existsSync(join(projectRoot, ".flywheel", "log"))) cpSync(join(projectRoot, ".flywheel", "log"), join(context.evidenceDir, "executor-log"), { recursive: true })
    try {
      await serve?.stop()
    } catch (error) {
      failures.push(`parallel sessions cleanup: ${String(error)}`)
    }
  }
  return { metrics, failures }
}
