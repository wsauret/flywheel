import { describe, expect, test } from "bun:test"
import { createMessagePortProcessEndpoint, type InternalProcessEndpoint } from "../../../../../src/infra/process/channels/internal-process-channel.js"
import { createReattachableProcessEndpoint } from "../../../../../src/infra/process/channels/reattachable-process-endpoint.js"

function pair(): readonly [InternalProcessEndpoint<unknown, unknown>, InternalProcessEndpoint<unknown, unknown>] {
  const channel = new MessageChannel()
  return [
    createMessagePortProcessEndpoint({ port: channel.port1, decode: (value) => value }),
    createMessagePortProcessEndpoint({ port: channel.port2, decode: (value) => value }),
  ]
}

function manualClock() {
  const timers = new Set<() => void>()
  return {
    setTimer: (fire: () => void) => {
      const timer = (): void => fire()
      timers.add(timer)
      return () => { timers.delete(timer) }
    },
    fire() {
      const due = Array.from(timers)
      timers.clear()
      for (const run of due) run()
    },
    get pending() { return timers.size },
  }
}

test("neither the transport nor its reattachable endpoint replays a message to handlers added during dispatch", async () => {
  const [transport, peer] = pair()
  const endpoint = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 1_000 })
  endpoint.attach(transport)

  function observeDispatch(source: InternalProcessEndpoint<unknown, unknown>) {
    const done = Promise.withResolvers<void>()
    const first: unknown[] = []
    const late: unknown[] = []
    const stop = source.onMessage((message) => {
      first.push(message)
      stop()
      source.onMessage((next) => { late.push(next); done.resolve() })
    })
    return done.promise.then(() => ({ first, late }))
  }

  try {
    const direct = observeDispatch(transport)
    const forwarded = observeDispatch(endpoint)
    await peer.send({ n: 1 })
    await peer.send({ n: 2 })
    const expected = { first: [{ n: 1 }], late: [{ n: 2 }] }
    expect(await direct).toEqual(expected)
    expect(await forwarded).toEqual(expected)
  } finally {
    endpoint.close("done")
    await peer.closed
  }
})

describe("reattachable process endpoint", () => {
  test("a lost transport detaches, sends wait, and a new transport carries them", async () => {
    const clock = manualClock()
    const endpoint = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 1_000, ...clock })
    const received: unknown[] = []
    const firstArrival = Promise.withResolvers<void>()
    endpoint.onMessage((message) => { received.push(message); firstArrival.resolve() })
    let closed = false
    void endpoint.closed.then(() => { closed = true })
    const detached: string[] = []
    let reattached = 0
    endpoint.onDetach((reason) => { detached.push(reason.message) })
    endpoint.onReattach(() => { reattached += 1 })

    const [first, firstPeer] = pair()
    endpoint.attach(first)
    await firstPeer.send({ n: 1 })
    await firstArrival.promise

    firstPeer.close("socket reset")
    await first.closed
    expect(received).toEqual([{ n: 1 }])
    expect(endpoint.attached).toBe(false)
    expect(detached).toEqual(["internal process endpoint peer closed"])
    expect(clock.pending).toBe(1)

    let delivered = false
    const waiting = endpoint.send({ n: 2 }).then(() => { delivered = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(delivered).toBe(false)

    const [second, secondPeer] = pair()
    const seen: unknown[] = []
    const arrived = Promise.withResolvers<void>()
    secondPeer.onMessage((message) => { seen.push(message); arrived.resolve() })
    endpoint.attach(second)
    await waiting
    await arrived.promise
    expect(reattached).toBe(1)
    expect(clock.pending).toBe(0)
    expect(closed).toBe(false)
    endpoint.close("done")
    await secondPeer.closed
    expect(seen).toEqual([{ n: 2 }])
  })

  test("the deadline passing with nothing reattached closes the endpoint with the cause", async () => {
    const clock = manualClock()
    const endpoint = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 250, ...clock })
    const [first, firstPeer] = pair()
    endpoint.attach(first)
    firstPeer.close("socket reset")
    await first.closed
    const pending = endpoint.send({ n: 2 })
    clock.fire()
    await expect(pending).rejects.toThrow("not reattached within 250ms")
    await endpoint.closed
    let reason = ""
    endpoint.onClose((error) => { reason = error.message })
    expect(reason).toContain("not reattached within 250ms")
    expect(reason).toContain("peer closed")
  })

  test("attaching over a live transport supersedes it and an explicit close closes the transport", async () => {
    const clock = manualClock()
    const endpoint = createReattachableProcessEndpoint<unknown, unknown>({ reattachDeadlineMs: 1_000, ...clock })
    const [first] = pair()
    const [second] = pair()
    endpoint.attach(first)
    endpoint.attach(second)
    await first.closed
    expect(endpoint.attached).toBe(true)
    endpoint.close("generation ended")
    await second.closed
    await endpoint.closed
    await expect(endpoint.send({})).rejects.toThrow("generation ended")
  })
})
