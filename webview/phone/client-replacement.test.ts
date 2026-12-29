import { expect, jest, test } from "bun:test"
import { phoneClientReplacement } from "./client-replacement.js"

const IDENTITY = "a".repeat(64)
const CLIENT = "https://relay.test/client/desk"
const FILES = [`${CLIENT}/current`, `${CLIENT}/${IDENTITY}/phone/webview.js`, `${CLIENT}/${IDENTITY}/phone/webview.css`]

/** A page whose visibility the test sets, on a relay that `answer` speaks for. */
function phonePage(visibilityState: DocumentVisibilityState, answer: (url: string, signal: AbortSignal) => Promise<Response>) {
  const previous = ["document", "fetch"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const page = Object.assign(new EventTarget(), { visibilityState })
  const asked: string[] = []
  Object.defineProperty(globalThis, "document", { configurable: true, value: page })
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: (url: string, init?: { signal?: AbortSignal }) => {
    asked.push(url)
    return answer(url, init?.signal ?? new AbortController().signal)
  } })
  return {
    asked,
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
const settle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve() }

function replacementOf(waitsForVisible: boolean) {
  let reloads = 0
  const replacement = phoneClientReplacement({
    waitsForVisible,
    runtime: () => ({ runtimeId: "desk", relay: "wss://relay.test" }),
    reload: () => { reloads++ },
  })
  return { ...replacement, get reloads() { return reloads } }
}

test("the installed iOS app fetches and reloads only while it shows, and a hidden page elsewhere does both at once", async () => {
  const { signal } = new AbortController()
  using page = phonePage("hidden", served)
  const installed = replacementOf(true)
  const preparing = installed.prepare(signal)
  await settle()
  expect(page.asked).toEqual([])
  page.show("visible")
  await preparing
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
  const tab = replacementOf(false)
  await tab.prepare(signal)
  await tab.commit(signal)
  expect(page.asked).toEqual(FILES)
  expect(tab.reloads).toBe(1)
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
    using _page = phonePage("visible", async (url, signal) => {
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
