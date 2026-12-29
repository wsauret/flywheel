import { expect, test } from "bun:test"

import { downloadClient } from "./client-files.js"

const BASE = "https://relay.flywl.sh/client/desk/identity/phone"

/** Downloads with `answer` as the relay. An answer can hold a body open. */
function downloading(answer: (file: string, signal: AbortSignal) => Response | Promise<Response>) {
  const page = new AbortController()
  const signals = new Map<string, AbortSignal>()
  let progress = 0
  const files = downloadClient(BASE, {
    fetch: async (url, signal) => {
      const file = url.slice(BASE.length + 1)
      signals.set(file, signal)
      return answer(file, signal)
    },
    signal: page.signal,
    progress: () => {
      page.signal.throwIfAborted()
      progress += 1
    },
  })
  return { files, page, signals, progress: () => progress }
}

/** A body that sends `first` and then nothing, until it is aborted. */
function halted(first: string, signal: AbortSignal): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first))
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true })
    },
  }))
}

test("a client arrives whole, with characters that a chunk boundary split, and each chunk is progress", async () => {
  const bytes = new TextEncoder().encode("a·b")
  const subject = downloading((file) => file === "webview.css" ? new Response("style") : new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })))
  expect(await subject.files).toEqual({ script: "a·b", style: "style" })
  expect(subject.progress()).toBeGreaterThanOrEqual(bytes.length)
})

test("a relay that answers it has no such client is told apart from a request that fails, and either ends the other file", async () => {
  for (const status of [404, 503]) {
    const subject = downloading((file, signal) => file === "webview.css" ? new Response("", { status }) : halted("half", signal))
    expect(await subject.files).toBeUndefined()
    expect(subject.signals.get("webview.js")?.aborted).toBe(true)
  }
  const broken = downloading((file, signal) => file === "webview.css" ? Promise.reject(new TypeError("Load failed")) : halted("half", signal))
  await expect(broken.files).rejects.toThrow("Load failed")
  expect(broken.signals.get("webview.js")?.aborted).toBe(true)
  await expect(downloading(() => new Response("", { status: 502 })).files).rejects.toThrow("502")
})

test("a script that stops halfway never resolves as a client, and giving the page's try up ends its request", async () => {
  const subject = downloading((file, signal) => file === "webview.css" ? new Response("style") : halted("half", signal))
  subject.page.abort()
  await expect(subject.files).rejects.toThrow()
  expect(subject.signals.get("webview.js")?.aborted).toBe(true)
})
