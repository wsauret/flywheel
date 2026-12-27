import { describe, expect, test } from "bun:test"
import { createReattachableProcessEndpoint } from "../../../../src/infra/process/channels/reattachable-process-endpoint.js"
import { connectProjectExecutionChannel, ProjectExecutionStopping, serveProjectExecutionChannel } from "../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import { deferred, endpointPair, manualClock, requestFrame, runtimeHarness } from "./project-execution-channel-fixtures.js"

/** How many calls a client sends before it queues the rest, read from a
 *  burst far larger than that bound. A watch statement bypasses the call
 *  queue, so it arrives after every request that the client sent before it. */
async function clientCapacity(): Promise<number> {
  const burst = 128
  const [peer, endpoint] = endpointPair()
  let sent = 0
  const flushed = deferred<void>()
  peer.onMessage((value) => {
    if (typeof value === "object" && value !== null && "kind" in value && value.kind === "watch") flushed.resolve()
    else sent += 1
  })
  const client = connectProjectExecutionChannel(endpoint, { clock: manualClock().clock })
  const calls = Array.from({ length: burst }, (_, index) => client.dispatch({ type: "session.close", sessionId: `${index}` }).catch(() => undefined))
  client.watchOutput([])
  await flushed.promise
  await client.close()
  await Promise.all(calls)
  expect(sent).toBeGreaterThan(0)
  expect(sent).toBeLessThan(burst)
  return sent
}

/** A channel whose task runs until the test ends it, over transports that the test cuts and replaces. */
function taskOverTransports() {
  const account = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 10_000 })
  const executor = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 10_000 })
  let live: ReturnType<typeof endpointPair>
  /** `loses` names the side whose messages the transport takes and never delivers, or holds until it fails with them. */
  const attach = (loses?: { readonly side: "account" | "executor"; readonly send: "vanishes" | "fails" }) => {
    live = endpointPair()
    const lossy = (endpoint: (typeof live)[number], side: "account" | "executor") => loses?.side !== side ? endpoint : {
      ...endpoint,
      async send() {
        if (loses.send === "vanishes") return
        await endpoint.closed
        throw new Error("internal process endpoint peer closed")
      },
    }
    account.attach(lossy(live[0], "account"))
    executor.attach(lossy(live[1], "executor"))
  }
  const runs: { readonly signal: AbortSignal; readonly end: (answer: string) => void }[] = []
  const started = deferred<void>()
  const stop = serveProjectExecutionChannel({
    ...runtimeHarness().runtime,
    runTask: (_task, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { reject(signal.reason) }, { once: true })
      runs.push({ signal, end: resolve })
      started.resolve()
    }),
  }, executor)
  const client = connectProjectExecutionChannel(account)
  const withdrawal = new AbortController()
  return {
    attach, runs, withdrawal, started: () => started.promise,
    run: () => client.runTask({ module: "probe", task: "write", input: null }, withdrawal.signal).catch((error: unknown) => error),
    async cut() {
      live[0].close("socket reset")
      await Promise.all(live.map((endpoint) => endpoint.closed))
    },
    /** Resolves once each side has read what the other sent before. */
    async exchanged() { await client.query({ type: "commandUsageSnapshot" }) },
    async close() {
      withdrawal.abort()
      for (const run of runs) run.end("closed")
      await client.close()
      executor.close()
      await stop()
    },
  }
}

describe("a module task over a transport that is replaced", () => {
  test("goes on as the one run and answers over the next transport", async () => {
    const task = taskOverTransports()
    task.attach()
    const answer = task.run()
    await task.started()
    await task.cut()
    task.attach()
    await task.exchanged()
    expect(task.runs.map(({ signal }) => signal.aborted)).toEqual([false])
    task.runs[0]!.end("written")
    expect(await answer).toBe("written")
    await task.close()
  })

  test("runs once when the transport lost its request", async () => {
    const task = taskOverTransports()
    task.attach({ side: "account", send: "fails" })
    const answer = task.run()
    await task.cut()
    task.attach()
    await task.started()
    task.runs[0]!.end("written")
    expect(await answer).toBe("written")
    expect(task.runs).toHaveLength(1)
    await task.close()
  })

  test.each(["vanishes", "fails"] as const)("answers without a second run when its answer %s with the transport", async (send) => {
    const task = taskOverTransports()
    task.attach()
    const answer = task.run()
    await task.started()
    await task.cut()
    task.attach({ side: "executor", send })
    task.runs[0]!.end("written")
    await Bun.sleep(0)
    await task.cut()
    task.attach()
    expect(await answer).toBe("written")
    await task.exchanged()
    expect(task.runs).toHaveLength(1)
    await task.close()
  })

  test.each(["while no transport is attached", "in a message that the transport lost"])("ends its run when its caller withdraws it %s", async (when) => {
    const task = taskOverTransports()
    task.attach()
    const answer = task.run()
    await task.started()
    await task.cut()
    if (when !== "while no transport is attached") task.attach({ side: "account", send: "vanishes" })
    task.withdrawal.abort(new Error("Cloud agents are being removed."))
    expect(await answer).toMatchObject({ message: "Cloud agents are being removed." })
    if (when !== "while no transport is attached") await task.cut()
    task.attach()
    await task.exchanged()
    expect(task.runs.map(({ signal }) => signal.aborted)).toEqual([true])
    await task.close()
  })
})

describe("project execution call deadlines and capacity", () => {
  test("a query that the account withdraws aborts on the executor, and the executor's late answer is dropped", async () => {
    const [serverEndpoint, clientEndpoint] = endpointPair()
    const harness = runtimeHarness()
    const started = deferred<AbortSignal>()
    const finish = deferred<void>()
    const stop = serveProjectExecutionChannel({
      ...harness.runtime,
      query: async (request, options) => {
        started.resolve(options?.signal ?? new AbortController().signal)
        await finish.promise
        return harness.runtime.query(request)
      },
    }, serverEndpoint)
    const client = connectProjectExecutionChannel(clientEndpoint)
    const withdrawal = new AbortController()
    const withdrawn = client.query({ type: "commandUsageSnapshot" }, { signal: withdrawal.signal }).then(() => undefined, (error: unknown) => error)
    const executorSignal = await started.promise
    withdrawal.abort()
    expect(await withdrawn).toMatchObject({ name: "AbortError" })
    const aborted = deferred<void>()
    if (executorSignal.aborted) aborted.resolve()
    else executorSignal.addEventListener("abort", () => aborted.resolve(), { once: true })
    await aborted.promise
    finish.resolve()
    // The withdrawn call keeps its slot until the late answer, and the channel goes on serving.
    expect(await client.query({ type: "commandUsageSnapshot" })).toMatchObject({ snapshotPosition: 7 })
    await client.close()
    await stop()
  })

  test("a module task has no deadline, and tells an answer, a failure, a withdrawal, and a stop of the executor apart", async () => {
    const [serverEndpoint, clientEndpoint] = endpointPair()
    const started = deferred<void>()
    const finish = deferred<void>()
    const waits = deferred<void>()
    const aborted = deferred<void>()
    const stop = serveProjectExecutionChannel({
      ...runtimeHarness().runtime,
      async runTask({ task, input }, signal) {
        if (task === "fails") throw new Error("No model is signed in.")
        if (task === "stops") throw new ProjectExecutionStopping()
        if (task === "waits") {
          waits.resolve()
          return await new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { aborted.resolve(); reject(signal.reason) }, { once: true }) })
        }
        started.resolve()
        await finish.promise
        return { echo: input }
      },
    }, serverEndpoint)
    const timer = manualClock()
    const client = connectProjectExecutionChannel(clientEndpoint, { clock: timer.clock })
    const never = new AbortController().signal
    const run = (task: string, signal = never) => client.runTask({ module: "probe", task, input: { of: task } }, signal)
    const answered = run("answers")
    await started.promise
    timer.expireAll()
    finish.resolve()
    expect(await answered).toEqual({ echo: { of: "answers" } })
    // Bun's `rejects` hangs on a call that is still on its way through this channel, so each call settles first.
    const failure = (call: Promise<unknown>) => call.then(() => undefined, (error: unknown) => error)
    expect(await failure(run("fails"))).toMatchObject({ message: "No model is signed in." })
    expect(await failure(run("stops"))).toBeInstanceOf(ProjectExecutionStopping)
    const withdrawal = new AbortController()
    const withdrawn = failure(run("waits", withdrawal.signal))
    await waits.promise
    withdrawal.abort(new Error("Cloud agents are being removed."))
    expect(await withdrawn).toMatchObject({ message: "Cloud agents are being removed." })
    await aborted.promise
    await client.close()
    await stop()
  })

  test("a late reply frees one slot without answering the next read", async () => {
    const capacity = await clientCapacity()
    const [peer, clientEndpoint] = endpointPair()
    const requests: Array<{ id: string }> = []
    const capacityReached = deferred<void>()
    const extraRequest = deferred<void>()
    const flushed = deferred<void>()
    peer.onMessage((value) => {
      if (typeof value === "object" && value !== null && "kind" in value && value.kind === "watch") return flushed.resolve()
      requests.push(requestFrame(value))
      if (requests.length === capacity) capacityReached.resolve()
      if (requests.length === capacity + 1) extraRequest.resolve()
    })
    const timer = manualClock()
    const client = connectProjectExecutionChannel(clientEndpoint, { clock: timer.clock })
    const expired = Array.from({ length: capacity }, () =>
      client.query({ type: "commandUsageSnapshot" }).catch((cause: unknown) => cause))
    await capacityReached.promise
    timer.expireAll()
    const failures = await Promise.all(expired)
    expect(failures[0]).toMatchObject({ name: "RuntimeCallTimeout", message: expect.stringContaining("did not respond") })

    const admitted = client.query({ type: "commandUsageSnapshot" })
    client.watchOutput([])
    await flushed.promise
    expect(requests).toHaveLength(capacity)

    await peer.send({
      kind: "result",
      id: requests[0]!.id,
      result: { snapshotPosition: 1, usage: { uses: [] } },
    })
    await extraRequest.promise
    expect(requests).toHaveLength(capacity + 1)
    const result = { snapshotPosition: 2, usage: { uses: [] } }
    await peer.send({ kind: "result", id: requests[capacity]!.id, result })
    expect(await admitted).toEqual(result)
    const pending = client.query({ type: "commandUsageSnapshot" })
    peer.close()
    await expect(pending).rejects.toThrow("closed")
  })

  test("expires a queued read without sending it, keeps mutations alive and admits waiting calls in order", async () => {
    const capacity = await clientCapacity()
    const [peer, endpoint] = endpointPair()
    const requests: Array<{ id: string }> = []
    const frames: unknown[] = []
    const full = deferred<void>()
    const admitted = deferred<void>()
    peer.onMessage(value => {
      frames.push(value)
      requests.push(requestFrame(value))
      if (requests.length === capacity) full.resolve()
      if (requests.length === capacity + 2) admitted.resolve()
    })
    const timer = manualClock()
    const client = connectProjectExecutionChannel(endpoint, { clock: timer.clock })
    const occupying = Array.from({ length: capacity }, (_, index) => client.dispatch({ type: "session.close", sessionId: `${index}` }).catch(() => undefined))
    await full.promise
    const expired = client.query({ type: "commandUsageSnapshot" }).catch(cause => cause)
    timer.expireAll()
    expect(await expired).toMatchObject({ name: "RuntimeCallTimeout" })
    const queued = [client.dispatch({ type: "session.close", sessionId: "first" }), client.query({ type: "commandUsageSnapshot" })]
    expect(requests).toHaveLength(capacity)
    for (const request of requests.slice(0, 2)) await peer.send({ kind: "result", id: request.id, result: { ok: true } })
    expect(await occupying[0]).toEqual({ ok: true })
    await admitted.promise
    expect(frames.slice(capacity)).toMatchObject([
      { kind: "dispatch", mutation: { sessionId: "first" } },
      { kind: "query", query: { type: "commandUsageSnapshot" } },
    ])
    const result = { snapshotPosition: 7, usage: { uses: [] } }
    await peer.send({ kind: "result", id: requests[capacity]!.id, result: { ok: true } })
    await peer.send({ kind: "result", id: requests[capacity + 1]!.id, result })
    expect(await Promise.all(queued)).toEqual([{ ok: true }, result])
    await client.close()
    await Promise.all(occupying)
  })
})
