import { Effect, Schema } from "effect"
import { Host, StreamingResponse } from "psychoscript/effect"
import { isRecord } from "../../../../../infra/guards/record.js"
import { checkedUrl } from "../fetch-checks.js"
import { fileBytes, handleOf, readOptions } from "./bun-file.js"
import { CallError, type CallAnswer, type RunContext } from "./run-context.js"

// `fetch` over the script form of the shell tool. The host makes the request. The script gets its response when the
// headers arrive, and each read of the body pulls one part from the host.

const FETCH = "fetch"
const OPTIONS = { method: "string", redirect: "string", headers: "any", body: "any", signal: "any" } as const

/** What the host answers when the headers arrive. The header values cross beside it. */
const Head = Schema.Struct({ status: Schema.Number, statusText: Schema.String, url: Schema.String, redirected: Schema.Boolean, body: Schema.Boolean })
const decodeHead = Schema.decodeUnknownSync(Head)

/** Fails a request or a read with the error that `fetch` gives for it. A refusal by the host stays as it is. */
const withFetchErrors = <Answer>(call: Effect.Effect<Answer, unknown>) => Effect.mapError(call, (error) => {
  if (!(error instanceof CallError)) return error
  if (error.name === "TimeoutError") return new DOMException(error.message, error.name)
  const { name: _name, ...fields } = { ...error }
  return Object.assign(new TypeError(error.message), fields)
})

/** Fails with the reason of `signal` when it aborts, after it ended the request at the host. */
const abortOf = (run: RunContext, key: string, signal: AbortSignal) => Effect.callback<never, unknown>((resume) => {
  const onAbort = (): void => {
    run.calls.cancel(key, true)
    resume(Effect.fail(signal.reason))
  }
  if (signal.aborted) return onAbort()
  signal.addEventListener("abort", onAbort, { once: true })
  return Effect.sync(() => signal.removeEventListener("abort", onAbort))
})

/** The response of one request. Its stream buffers nothing ahead of the program, so the server feels its pace. */
function responseOf(run: RunContext, key: string, { value, data }: CallAnswer, signal: AbortSignal | undefined): StreamingResponse {
  const { body: hasBody, redirected, status, statusText, url } = decodeHead(value)
  let part = 0
  /** Set once the program reads the whole body at once, so its parts count in the budget together. */
  let whole = false
  let onAbort = (): void => {}
  const stopListening = (): void => signal?.removeEventListener("abort", onAbort)
  const body = !hasBody ? null : new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      onAbort = () => {
        run.calls.cancel(key, true)
        controller.error(signal?.reason)
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
    },
    async pull(controller) {
      const pulled = withFetchErrors(run.calls.pull(key, `${key}:body:${part++}`, whole)).pipe(Effect.tapError(() => Effect.sync(stopListening)))
      const { data: next } = await Effect.runPromise(pulled)
      if (next) return controller.enqueue(next.bytes)
      stopListening()
      controller.close()
    },
    cancel() {
      stopListening()
      run.calls.cancel(key, false)
    },
  }, { highWaterMark: 0 })
  // `Response` takes no URL and refuses some statuses that servers send, and a clone would lose both.
  const dressed = (response: Response): Response => {
    const reads = (["text", "json", "bytes", "arrayBuffer"] as const).map((name) => [name, { value: () => {
      // The platform refuses to read a body that a reader holds or that was read, and a reader then goes on in chunks.
      if (!response.bodyUsed && !response.body?.locked) whole = true
      return Response.prototype[name].call(response)
    } }] as const)
    return Object.defineProperties(response, {
      url: { value: url }, status: { value: status }, statusText: { value: statusText }, ok: { value: status >= 200 && status < 300 },
      clone: { value: () => {
        // The platform queues all that the faster copy reads for the other one, which no budget counts.
        if (response.body) throw new TypeError("fetch cannot clone a response with a body in Code Mode. Read the body once and keep the value.")
        return dressed(Response.prototype.clone.call(response))
      } },
      ...Object.fromEntries(reads),
    })
  }
  return new StreamingResponse(dressed(new Response(body, { headers: (data?.headers ?? []).map(([name, text]): [string, string] => [name, text]) })), redirected)
}

/** Sends one request to the host. `Request` normalizes the method, the headers and the body, and names what is wrong. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the arguments that model-written Code Mode code passes
const startFetch = Effect.fnUntraced(function* (run: RunContext, key: string, [input, options]: ReadonlyArray<unknown>) {
  const init = readOptions(FETCH, options, OPTIONS)
  const { redirect, headers } = init
  // The read of a file is an effect, so an empty body stands for the file until the whole request is checked.
  const file = handleOf(init["body"])
  const body = file ? new Uint8Array(0) : init["body"]
  const url = yield* checkedUrl(input, { body, signal: init["signal"] })
  const signal = init["signal"] instanceof AbortSignal ? init["signal"] : undefined
  const notAborted = Effect.suspend(() => signal?.aborted ? Effect.fail(signal.reason) : Effect.void)
  yield* notAborted
  const method = String(init["method"] ?? "GET").toUpperCase()
  // SAFETY: `Request` checks each value at run time and throws the TypeError that the program sees.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: options that model-written Code Mode code passes
  const request = new Request(url, { method, ...(redirect === undefined ? {} : { redirect }), ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body }) } as RequestInit)
  // Bun sends a method that it does not know as a GET.
  if (request.method !== method) throw new TypeError(`fetch does not support the method ${JSON.stringify(init["method"])}.`)
  // Bun loses the type that a body gives its request once something reads the body.
  const fields = [...request.headers]
  const given = file || request.body === null ? undefined : new Uint8Array(yield* Effect.promise(() => request.arrayBuffer()))
  // Bun's `Request` takes such a body, and its `fetch` refuses it.
  if ((file || given?.byteLength) && (method === "GET" || method === "HEAD")) throw new TypeError(`fetch cannot send a body with the method ${method}.`)
  const sent = file ? yield* fileBytes(run, `${key}:source`, file) : given
  yield* notAborted
  run.calls.start({
    name: FETCH, scriptFunction: true, key, line: run.loggedLines(),
    input: {
      url, method,
      ...(fields.length === 0 ? {} : { headers: fields.map(([name]) => name) }),
      ...(sent ? { body_bytes: sent.byteLength } : {}),
      ...(redirect === undefined ? {} : { redirect: request.redirect }),
      ...(signal ? { signal: true } : {}),
    },
    data: { bytes: sent ?? new Uint8Array(0), headers: fields },
  })
  return null
}, Effect.catchDefect((error) => Effect.fail(error)))

/** `await fetch(url, options?)`. A script that waits for the headers can be suspended: the host holds the request, and
 *  the engine saves the arguments of a waiting call, so what can hold a secret leaves them first. */
export const fetch = (run: RunContext) => Host.durableFn({
  start: (args, { key }) => startFetch(run, key, args).pipe(Effect.ensuring(Effect.sync(() => {
    const [, init] = args
    if (!isRecord(init)) return
    delete init["headers"]
    delete init["body"]
  }))),
  wait: (_started, { key, args }) => {
    const [, init] = args
    const signal = isRecord(init) && init["signal"] instanceof AbortSignal ? init["signal"] : undefined
    const answer = withFetchErrors(run.calls.wait(key, FETCH))
    return Effect.map(signal ? Effect.raceFirst(answer, abortOf(run, key, signal)) : answer, (head) => responseOf(run, key, head, signal))
  },
  // The host's nested batch owns the call and ends it with the script.
  cancel: () => Effect.void,
})
