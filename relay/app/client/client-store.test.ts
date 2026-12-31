import { expect, jest, test } from "bun:test"

import { memoryCaches, withGlobals } from "../../../webview/src/test-support/cache-storage-fixture.js"
import type { ClientSource, KnownRuntime } from "./client-choice.js"
import type { ClientFiles } from "../../../src/protocol/modules/remote/kept-client.js"
import { fetchAhead, openClient, settleClients } from "./client-store.js"

const A = "a".repeat(64)
const B = "b".repeat(64)
const C = "c".repeat(64)
const RELAY = "wss://relay.test"
const FILES = "flywheel-clients"

const build = (runtimeId: string, identity: string): ClientSource => ({ runtimeId, relay: RELAY, identity })
const paired = (...ids: string[]) => ids.map((runtimeId) => ({ runtimeId, publicKey: "key", relay: RELAY, label: runtimeId, pairedAt: 1 }))
const named = (runtimeId: string, current: string | undefined): KnownRuntime => ({ runtimeId, relay: RELAY, current })
const files = (identity: string): ClientFiles => ({ script: `script ${identity[0]}`, style: `style ${identity[0]}` })

/** This phone's storage, and a relay that serves every build unless `answer`
 *  says otherwise. */
function phone(answer?: (url: string) => Response) {
  const memory = memoryCaches("https://phone.test")
  const globals = withGlobals({ caches: memory.caches })
  const asked: string[] = []
  const effects = {
    signal: new AbortController().signal,
    progress: () => {},
    fetch: async (url: string) => {
      asked.push(url)
      return answer?.(url) ?? new Response(`${url.endsWith(".js") ? "script" : "style"} ${url.split("/").at(-3)?.[0]}`)
    },
  }
  return {
    memory,
    asked,
    ahead: (source: ClientSource) => fetchAhead(source, effects),
    open: (source: ClientSource) => openClient(source, effects),
    /** The builds in storage, as `<machine>/<place> <first letter>`. */
    kept: () => memory.entries(FILES).map(({ path, headers }) => `${path.replace("/stored-client/", "")} ${headers.get("x-client-identity")?.[0]}`).sort(),
    [Symbol.dispose]: () => globals[Symbol.dispose](),
  }
}

test("a build that a notification fetched opens with no request, and another build is downloaded", async () => {
  using subject = phone()
  await subject.ahead(build("desk", B))
  await subject.ahead(build("desk", B))
  expect(subject.asked).toHaveLength(2)
  expect(await subject.open(build("desk", B))).toEqual(files(B))
  expect(subject.asked).toHaveLength(2)
  expect(await subject.open(build("desk", C))).toEqual(files(C))
  expect(subject.asked).toHaveLength(4)
})

test("a download cut halfway keeps nothing, not even the file that arrived, and leaves the earlier build", async () => {
  let cut = false
  using subject = phone((url) => cut && url.endsWith(".js")
    ? new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1])); controller.error(new TypeError("Load failed")) } }))
    : new Response("whole"))
  cut = true
  await expect(subject.ahead(build("desk", B))).rejects.toThrow("Load failed")
  expect(subject.kept()).toEqual([])
  cut = false
  await subject.ahead(build("desk", B))
  cut = true
  await expect(subject.ahead(build("desk", C))).rejects.toThrow("Load failed")
  expect(subject.kept()).toEqual(["desk/ahead b"])
})

test("the page opens a kept client only when its recorded relay is the machine's relay, and one with no record still opens", async () => {
  using subject = phone()
  const cache = await subject.memory.caches.open(FILES)
  await cache.put("/stored-client/desk/ahead", Response.json({ script: "foreign script", style: "foreign style" }, { headers: { "x-client-identity": B, "x-client-relay": "wss://other.test" } }))
  expect(await subject.open(build("desk", B))).toEqual(files(B))
  expect(subject.asked).toHaveLength(2)

  // A build the worker fetched records its relay and replaces an entry from another relay.
  await cache.put("/stored-client/desk/ahead", Response.json({ script: "foreign script", style: "foreign style" }, { headers: { "x-client-identity": B, "x-client-relay": "wss://other.test" } }))
  await subject.ahead(build("desk", B))
  expect(subject.asked).toHaveLength(4)
  const [kept] = subject.memory.entries(FILES).filter((entry) => entry.path === "/stored-client/desk/ahead")
  expect(kept?.headers.get("x-client-identity")).toBe(B)
  expect(kept?.headers.get("x-client-relay")).toBe(RELAY)
  expect(await subject.open(build("desk", B))).toEqual(files(B))
  expect(subject.asked).toHaveLength(4)

  // Entries from before the record, or from a page or shell that writes none, stay valid.
  await cache.put("/stored-client/desk/opened", Response.json({ script: "kept opened", style: "kept style" }, { headers: { "x-client-identity": A } }))
  expect(await subject.open(build("desk", A))).toEqual({ script: "kept opened", style: "kept style" })
  await cache.put("/stored-client/desk/opened", Response.json({ script: "paired relay", style: "paired style" }, { headers: { "x-client-identity": C, "x-client-relay": RELAY } }))
  expect(await subject.open(build("desk", C))).toEqual({ script: "paired relay", style: "paired style" })
  expect(subject.asked).toHaveLength(4)
})

test("storage that refuses or holds something unreadable falls back to the download", async () => {
  using subject = phone()
  await subject.memory.caches.open(FILES).then((cache) => cache.put("/stored-client/desk/opened", new Response("{", { headers: { "x-client-identity": A } })))
  expect(await subject.open(build("desk", A))).toEqual(files(A))
  subject.memory.state.refused = true
  expect(await subject.open(build("desk", A))).toEqual(files(A))
})

test("storage that never answers delays the download by two seconds and no more", async () => {
  using subject = phone()
  subject.memory.state.silent = true
  jest.useFakeTimers()
  try {
    const opening = subject.open(build("desk", A))
    jest.advanceTimersByTime(1_999)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(subject.asked).toEqual([])
    jest.advanceTimersByTime(1)
    expect(await opening).toEqual(files(A))
  } finally {
    jest.useRealTimers()
  }
})

test("each machine keeps its current build and no older one, and notifications that nobody opens never pile up builds", async () => {
  using subject = phone()
  await settleClients({ opened: { source: build("desk", A), files: files(A) }, known: [named("desk", A)], paired: paired("desk", "laptop") })
  await subject.ahead(build("laptop", A))
  await subject.ahead(build("desk", B))
  await subject.ahead(build("desk", C))
  // The page that shows build A may still have to open it again.
  expect(subject.kept()).toEqual(["desk/ahead c", "desk/opened a", "laptop/ahead a"])

  await settleClients({ opened: { source: build("desk", C), files: files(C) }, known: [named("desk", C), named("laptop", A)], paired: paired("desk", "laptop") })
  expect(subject.kept()).toEqual(["desk/opened c", "laptop/ahead a"])
  await settleClients({ opened: { source: build("desk", C), files: files(C) }, known: [named("desk", C), named("laptop", B)], paired: paired("desk", "laptop") })
  expect(subject.kept()).toEqual(["desk/opened c"])
})

test("a page that opened its last build because the relay was silent leaves the newer one for the next opening", async () => {
  using subject = phone()
  await subject.ahead(build("desk", B))
  await settleClients({ opened: { source: build("desk", A), files: files(A) }, known: [named("desk", undefined)], paired: paired("desk") })
  expect(subject.kept()).toEqual(["desk/ahead b", "desk/opened a"])
})

test("forgetting a machine deletes its builds at the next opening, also when it was the last one", async () => {
  using subject = phone()
  await subject.ahead(build("desk", A))
  await subject.ahead(build("laptop", A))
  await settleClients({ opened: undefined, known: [], paired: paired("desk") })
  expect(subject.kept()).toEqual(["desk/ahead a"])
  await settleClients({ opened: undefined, known: [], paired: [] })
  expect(subject.memory.names()).toEqual([])
})
