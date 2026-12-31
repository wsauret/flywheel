import { expect, jest, test } from "bun:test"
import { memoryCaches } from "../src/test-support/cache-storage-fixture.js"
import { phoneClientReplacement } from "./client-replacement.js"

const IDENTITY = "a".repeat(64)
const CLIENT = "https://relay.test/client/desk"
const FILES = [`${CLIENT}/current`, `${CLIENT}/${IDENTITY}/phone/webview.js`, `${CLIENT}/${IDENTITY}/phone/webview.css`]

/** A page whose visibility the test sets, on a relay that `answer` speaks for. */
function phonePage(visibilityState: DocumentVisibilityState, answer: (url: string, signal: AbortSignal) => Promise<Response>) {
  const memory = memoryCaches("https://phone.test")
  const previous = ["document", "fetch", "caches"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const page = Object.assign(new EventTarget(), { visibilityState })
  const asked: string[] = []
  Object.defineProperty(globalThis, "caches", { configurable: true, value: memory.caches })
  Object.defineProperty(globalThis, "document", { configurable: true, value: page })
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: (url: string, init?: { signal?: AbortSignal }) => {
    asked.push(url)
    return answer(url, init?.signal ?? new AbortController().signal)
  } })
  return {
    asked,
    memory,
    show(state: DocumentVisibilityState) {
      page.visibilityState = state
      page.dispatchEvent(new Event("visibilitychange"))
    },
    [Symbol.dispose]() {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

const served = async (url: string) => url.endsWith("/current") ? Response.json({ identity: IDENTITY }) : new Response("bytes")
// Bodies settle outside the microtask queue.
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => { setImmediate(resolve) }) }

function replacementOf(waitsForVisible: boolean) {
  let reloads = 0
  const replacement = phoneClientReplacement({
    waitsForVisible,
    runtime: () => ({ runtimeId: "desk", relay: "wss://relay.test" }),
    reload: () => { reloads++ },
  })
  return { ...replacement, get reloads() { return reloads } }
}

test("the installed iOS app fetches while it is hidden and reloads only once it shows, and a hidden page elsewhere does both at once", async () => {
  const { signal } = new AbortController()
  using page = phonePage("hidden", served)
  const installed = replacementOf(true)
  await installed.prepare(signal)
  expect(page.asked).toEqual(FILES)
  page.show("hidden")
  const committing = installed.commit(signal)
  await settle()
  expect(installed.reloads).toBe(0)
  page.show("visible")
  await committing
  expect(installed.reloads).toBe(1)

  page.show("hidden")
  page.asked.length = 0
  await page.memory.caches.delete("flywheel-clients")
  const tab = replacementOf(false)
  await tab.prepare(signal)
  await tab.commit(signal)
  expect(page.asked).toEqual(FILES)
  expect(tab.reloads).toBe(1)
})

test("a prepared build is kept for the reload, and one that a notification fetched is not downloaded again", async () => {
  using page = phonePage("hidden", served)
  const { signal } = new AbortController()
  await replacementOf(true).prepare(signal)
  const [kept] = page.memory.entries("flywheel-clients")
  expect(kept).toMatchObject({ path: "/stored-client/desk/ahead", text: JSON.stringify({ script: "bytes", style: "bytes" }) })
  expect(kept?.headers.get("x-client-identity")).toBe(IDENTITY)
  expect(kept?.headers.get("x-client-relay")).toBe("wss://relay.test")
  page.asked.length = 0
  await replacementOf(true).prepare(signal)
  expect(page.asked).toEqual([`${CLIENT}/current`])
})

test("storage that refuses or never answers does not hold up the replacement", async () => {
  jest.useFakeTimers()
  try {
    using page = phonePage("visible", served)
    const { signal } = new AbortController()
    page.memory.state.refused = true
    await replacementOf(true).prepare(signal)
    page.memory.state.silent = true
    let prepared = false
    void replacementOf(true).prepare(signal).then(() => { prepared = true })
    for (let step = 0; step < 2; step++) {
      await settle()
      expect(prepared).toBe(false)
      jest.advanceTimersByTime(2_000)
    }
    await settle()
    expect(prepared).toBe(true)
  } finally {
    jest.useRealTimers()
  }
})

test("a page that is let go while it waits never reloads", async () => {
  using page = phonePage("hidden", served)
  const lifetime = new AbortController()
  const installed = replacementOf(true)
  const committing = installed.commit(lifetime.signal).then(() => "reloaded", () => "refused")
  lifetime.abort()
  expect(await committing).toBe("refused")
  page.show("visible")
  expect(installed.reloads).toBe(0)
})

test("preparation ends on silence and not on total time", async () => {
  jest.useFakeTimers()
  try {
    let script: ReadableStreamDefaultController<Uint8Array> | undefined
    using page = phonePage("visible", async (url, signal) => {
      if (!url.endsWith("webview.js")) return served(url)
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          script = controller
          signal.addEventListener("abort", () => controller.error(signal.reason))
        },
      }))
    })
    let outcome = "pending"
    const prepare = () => {
      outcome = "pending"
      void replacementOf(true).prepare(new AbortController().signal).then(() => { outcome = "prepared" }, () => { outcome = "failed" })
    }
    prepare()
    await settle()
    // Two minutes in all, and never 20 seconds without a chunk.
    for (let chunk = 0; chunk < 8; chunk++) {
      jest.advanceTimersByTime(15_000)
      script?.enqueue(new Uint8Array([chunk]))
      await settle()
    }
    expect(outcome).toBe("pending")
    script?.close()
    await settle()
    expect(outcome).toBe("prepared")

    await page.memory.caches.delete("flywheel-clients")
    prepare()
    await settle()
    script?.enqueue(new Uint8Array([1]))
    await settle()
    jest.advanceTimersByTime(20_000)
    await settle()
    expect(outcome).toBe("failed")
  } finally {
    jest.useRealTimers()
  }
})

test("the time in which the page was suspended is not silence, and each arrival is progress", async () => {
  jest.useFakeTimers()
  try {
    let script: ReadableStreamDefaultController<Uint8Array> | undefined
    using _page = phonePage("hidden", async (url, signal) => {
      if (!url.endsWith("webview.js")) return served(url)
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          script = controller
          signal.addEventListener("abort", () => controller.error(signal.reason))
        },
      }))
    })
    let outcome = "pending"
    let arrivals = 0
    void replacementOf(true).prepare(new AbortController().signal, () => { arrivals++ }).then(() => { outcome = "prepared" }, () => { outcome = "failed" })
    await settle()
    // The clock moves for an hour and no timer runs until the page wakes.
    jest.setSystemTime(Date.now() + 3_600_000)
    jest.advanceTimersByTime(20_000)
    await settle()
    expect(outcome).toBe("pending")
    const before = arrivals
    script?.enqueue(new Uint8Array([1]))
    await settle()
    expect(arrivals).toBeGreaterThan(before)
    script?.close()
    await settle()
    expect(outcome).toBe("prepared")
  } finally {
    jest.useRealTimers()
  }
})
