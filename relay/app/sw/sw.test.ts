import { createHash } from "node:crypto"
import { expect, jest, test } from "bun:test"

import { memoryCaches, withGlobals } from "../../../webview/src/test-support/cache-storage-fixture.js"

const ORIGIN = "https://phone.test"
const IDENTITY = "a".repeat(64)
const TEMPLATE = await Bun.file(new URL("../index.html", import.meta.url)).text()

// The worker registers its handlers once, when it is first imported.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the event that the service worker platform dispatches
const handlers = new Map<string, (event: unknown) => void>()

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** One deploy of the hosted page. Its document names its script. */
function deploy(name: string) {
  const script = `script of ${name}`
  return { document: TEMPLATE.replace("__BUILD__", sha256(name)).replace("__BOOTSTRAP__", sha256(script)), script, path: `/bootstrap.js?v=${sha256(script)}` }
}

type Answer = (url: URL, signal: AbortSignal | undefined) => Response | Promise<Response>
const silence = () => new Promise<Response>(() => {})

interface Network {
  answer: Answer
  readonly asked: string[]
  /** The page's document in the browser's HTTP cache. */
  reopened: string | undefined
}

/** The worker in a browser whose Cache Storage and network the test sets,
 *  with no IndexedDB in the worker's global scope. */
async function worker(answer: Answer = silence) {
  const memory = memoryCaches(ORIGIN)
  const asked: string[] = []
  const network: Network = { answer, asked, reopened: undefined }
  const shown: string[] = []
  const navigated: string[] = []
  const opened: string[] = []
  const renewed: unknown[] = []
  const messages: unknown[] = []
  const window = { refusesFocus: false, listed: true, refusesNavigation: false }
  const globals = withGlobals({
    caches: memory.caches,
    fetch: async (request: string | { readonly url: string }, init?: { readonly signal?: AbortSignal; readonly cache?: RequestCache }) => {
      const url = new URL(typeof request === "string" ? request : request.url, ORIGIN)
      asked.push(url.href)
      // The browser's HTTP cache answers a reopened page's own request with the
      // document of that time, however old.
      if (url.pathname === "/" && init?.cache !== "no-store" && network.reopened !== undefined) return new Response(network.reopened)
      return network.answer(url, init?.signal)
    },
    indexedDB: undefined,
    self: {
      location: { origin: ORIGIN },
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the event that the service worker platform dispatches
      addEventListener: (type: string, listener: (event: unknown) => void) => handlers.set(type, listener),
      registration: {
        showNotification: async (title: string) => { await new Promise((resolve) => { setImmediate(resolve) }); shown.push(title) },
        pushManager: { subscribe: async (options: PushSubscriptionOptionsInit) => { renewed.push(options) } },
      },
      clients: {
        claim: async () => {},
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a structured-clone message posted to a window client
        matchAll: async () => !window.listed ? [] : [{ url: `${ORIGIN}/`, focus: async () => { if (window.refusesFocus) throw new DOMException("not focused", "InvalidStateError") }, navigate: async (url: string) => { if (window.refusesNavigation) throw new TypeError("still loading"); navigated.push(url) }, postMessage: (message: unknown) => { messages.push(message) } }],
        openWindow: async (url: string) => { opened.push(url); return window.listed ? {} : null },
      },
    },
  })
  await import("./sw.js")
  /** Dispatches an event and answers what the worker waits for. */
  const dispatch = (type: string, event: { readonly [key: string]: unknown }) => {
    const work: Promise<unknown>[] = []
    let response: Promise<Response> | undefined
    handlers.get(type)?.({ ...event, waitUntil: (promise: Promise<unknown>) => { work.push(promise) }, respondWith: (promise: Promise<Response>) => { response = promise } })
    return { done: Promise.all(work), response }
  }
  const request = (path: string, mode: string) => dispatch("fetch", { request: { url: new URL(path, ORIGIN).href, method: "GET", mode } })
  return {
    memory, network, shown, navigated, opened, renewed, messages, window, dispatch,
    navigate: (path = "/") => request(path, "navigate"),
    load: (path: string) => request(path, "no-cors"),
    push: (runtimeId: string, relay?: string) => dispatch("push", { data: { json: () => ({ title: "Question", body: "Which?", url: `/#session=s&runtime=${runtimeId}&placement=p`, ...(relay === undefined ? {} : { relay }) }) } }),
    clients: () => memory.entries("flywheel-clients").map(({ path }) => path),
    [Symbol.dispose]: () => globals[Symbol.dispose](),
  }
}

/** A host that serves one deploy. */
const serving = (page: { readonly document: string; readonly script: string }): Answer => (url) => new Response(url.pathname === "/bootstrap.js" ? page.script : page.document)

/** Lets the worker go as far as it can without the clock. Digests and bodies
 *  settle outside the microtask queue. */
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => { setImmediate(resolve) }) }

/** Moves the fake clock, and lets what waits on it run. */
async function pass(ms: number): Promise<void> {
  await settle()
  jest.advanceTimersByTime(ms)
  await settle()
}

const text = async (answered: { readonly response: Promise<Response> | undefined }) => (await answered.response)?.text()

test("the phone worker routes notification taps with focus recovery and reports renewed subscriptions", async () => {
  using phone = await worker()
  const click = () => phone.dispatch("notificationclick", { notification: { data: { url: `${ORIGIN}/#runtime=m&placement=p&session=s&attention=question` }, close() {} } }).done
  await click()
  const destination = new URL(phone.navigated[0]!)
  expect(destination.origin).toBe(ORIGIN)
  expect(destination.searchParams.get("notification")).toBeTruthy()
  expect(destination.hash).toBe("#runtime=m&placement=p&session=s&attention=question")
  expect(phone.opened).toEqual([])
  phone.window.refusesFocus = true
  await click()
  expect(new URL(phone.opened[0]!).searchParams.get("notification")).toBeTruthy()
  expect(new URL(phone.opened[0]!).search).not.toBe(destination.search)
  expect(new URL(phone.opened[0]!).hash).toBe(destination.hash)
  const renew = (newSubscription?: Pick<PushSubscription, "endpoint">) => phone.dispatch("pushsubscriptionchange", { oldSubscription: { options: { applicationServerKey: "old-key", userVisibleOnly: true } }, newSubscription }).done
  await renew()
  await renew({ endpoint: "https://push.test/new" })
  expect(phone.renewed).toEqual([{ applicationServerKey: "old-key", userVisibleOnly: true }])
  expect(phone.messages).toEqual([{ type: "flywheel.push.changed" }, { type: "flywheel.push.changed" }])
})

test("a tap whose window iOS is still reopening waits for that window and sends it to the address, and gives up after ten seconds", async () => {
  jest.useFakeTimers()
  try {
    using phone = await worker()
    phone.window.listed = false
    const click = () => phone.dispatch("notificationclick", { notification: { data: { url: `${ORIGIN}/#runtime=m&placement=p&session=s` }, close() {} } })
    const tapped = click()
    await pass(1_500)
    expect(phone.navigated).toEqual([])
    phone.window.listed = true
    phone.window.refusesNavigation = true
    await pass(100)
    phone.window.refusesNavigation = false
    await pass(100)
    await tapped.done
    expect(phone.navigated).toEqual([phone.opened[0]!])
    expect(new URL(phone.navigated[0]!).hash).toBe("#runtime=m&placement=p&session=s")

    phone.window.listed = false
    let ended = false
    void click().done.then(() => { ended = true })
    for (let waited = 0; waited < 101; waited++) await pass(100)
    expect(ended).toBe(true)
    expect(phone.navigated).toHaveLength(1)
  } finally {
    jest.useRealTimers()
  }
})

const relays: Answer = (url) => url.pathname.endsWith("/current") ? Response.json({ identity: IDENTITY }) : new Response("bytes")

test("a notification shows first, and then the build of the machine it names is kept from the relay the push names, with no IndexedDB", async () => {
  using phone = await worker(relays)
  expect(globalThis.indexedDB).toBeUndefined()
  let shownAtFirstRequest: readonly string[] | undefined
  phone.network.answer = (url, signal) => { shownAtFirstRequest ??= [...phone.shown]; return relays(url, signal) }
  await phone.push("laptop", "wss://two.test").done
  expect(phone.network.asked).toEqual([
    "https://two.test/client/laptop/current",
    `https://two.test/client/laptop/${IDENTITY}/phone/webview.js`,
    `https://two.test/client/laptop/${IDENTITY}/phone/webview.css`,
  ])
  expect(shownAtFirstRequest).toEqual(["Question"])
  expect(phone.clients()).toEqual(["/stored-client/laptop/ahead"])
  // A second notification for a build the phone has asks only for its name.
  await phone.push("laptop", "wss://two.test").done
  expect(phone.network.asked).toHaveLength(4)
})

test("a push without a relay, or with one that is not a ws or wss address, shows normally and fetches nothing", async () => {
  using phone = await worker(relays)
  await phone.push("desk").done
  await phone.push("desk", "https://two.test").done
  await phone.push("desk", "wss://").done
  await phone.push("desk", "ftp://two.test").done
  await phone.dispatch("push", { data: { json: () => ({ title: "Question", body: "Which?", url: "/", relay: "wss://two.test" }) } }).done
  expect(phone.shown).toEqual(["Question", "Question", "Question", "Question", "Question"])
  expect(phone.network.asked).toEqual([])
})

test("a preload that fails or hangs still shows the notification", async () => {
  using phone = await worker(relays)
  phone.network.answer = (url, signal) => url.pathname.endsWith(".js") ? Promise.reject(new TypeError("Load failed")) : relays(url, signal)
  await phone.push("desk", "wss://one.test").done
  phone.memory.state.refused = true
  await phone.push("desk", "wss://one.test").done
  phone.network.answer = silence
  void phone.push("desk", "wss://one.test")
  await settle()
  expect(phone.shown).toHaveLength(3)
  expect(phone.clients()).toEqual([])
})

test("opening the app ends a preload, so that the page's own download has the whole link", async () => {
  let ended = false
  using phone = await worker((url, signal) => {
    if (!url.pathname.includes("/phone/")) return url.origin === ORIGIN ? silence() : relays(url, signal)
    return new Promise((_, reject) => { signal?.addEventListener("abort", () => { ended = true; reject(signal.reason) }) })
  })
  const pushed = phone.push("desk", "wss://one.test")
  await settle()
  expect(ended).toBe(false)
  phone.navigate("/?notification=1")
  await pushed.done
  expect(ended).toBe(true)
  expect(phone.clients()).toEqual([])
})

test("a silent host opens the kept page after 1.5 s with its own script and no second wait, also at a notification's address", async () => {
  const one = deploy("one")
  using phone = await worker(serving(one))
  await phone.navigate().done
  phone.network.answer = silence
  jest.useFakeTimers()
  try {
    let shown: string | undefined
    void text(phone.navigate("/?notification=1")).then((document) => { shown = document })
    await pass(1_499)
    expect(shown).toBeUndefined()
    await pass(1)
    expect(shown).toBe(one.document)
    expect(await text(phone.load(one.path))).toBe(one.script)
  } finally {
    jest.useRealTimers()
  }
})

test("a healthy host's new page appears at the same opening, and an error or no connection opens the kept one", async () => {
  const [one, two] = [deploy("one"), deploy("two")]
  using phone = await worker(serving(one))
  await phone.navigate().done
  phone.network.answer = serving(two)
  const updated = phone.navigate()
  expect(await text(updated)).toBe(two.document)
  expect(await text(phone.load(two.path))).toBe(two.script)
  await updated.done
  for (const broken of [() => new Response("down", { status: 503 }), () => Promise.reject(new TypeError("offline"))]) {
    phone.network.answer = broken
    expect(await text(phone.navigate())).toBe(two.document)
    expect(await text(phone.load(two.path))).toBe(two.script)
  }
})

test("a page that iOS ended and reopens gets the host's page or the kept one, never the old document of the browser's cache", async () => {
  const [one, two] = [deploy("one"), deploy("two")]
  using phone = await worker(serving(two))
  await phone.navigate().done
  phone.network.reopened = one.document
  expect(await text(phone.navigate())).toBe(two.document)
  phone.network.answer = () => Promise.reject(new TypeError("offline"))
  expect(await text(phone.navigate())).toBe(two.document)
})

test("a host that answers late opens the kept version now and its new version next time", async () => {
  const [one, two] = [deploy("one"), deploy("two")]
  using phone = await worker(serving(one))
  await phone.navigate().done
  const late = Promise.withResolvers<Response>()
  phone.network.answer = (url) => url.pathname === "/" ? late.promise : new Response(two.script)
  jest.useFakeTimers()
  try {
    const slow = phone.navigate()
    await pass(1_500)
    expect(await text(slow)).toBe(one.document)
    // The new version takes the entry before the old document asks for its script.
    late.resolve(new Response(two.document))
    await slow.done
    expect(await text(phone.load(one.path))).toBe(one.script)
    phone.network.answer = silence
    const next = phone.navigate()
    await pass(1_500)
    expect(await text(next)).toBe(two.document)
  } finally {
    jest.useRealTimers()
  }
})

test("a host that alters the script, or whose deploy is half there, opens as it would without the worker and is not kept", async () => {
  const [one, two] = [deploy("one"), deploy("two")]
  using phone = await worker(serving(one))
  await phone.navigate().done
  // The host's asset fallback answers a missing script with a document.
  for (const half of [{ ...two, script: one.script }, { ...two, script: two.document }, { document: "<html>maintenance</html>", script: "" }]) {
    phone.network.answer = serving(half)
    const opening = phone.navigate()
    expect(await text(opening)).toBe(half.document)
    if (half.document === two.document) expect(await text(phone.load(two.path))).toBe(half.script)
    await opening.done
  }
  phone.network.answer = () => Promise.reject(new TypeError("offline"))
  expect(await text(phone.navigate())).toBe(one.document)
  expect(await text(phone.load(one.path))).toBe(one.script)
})

test("a host that dies inside the document opens the kept page, and with none kept the page gets what arrived", async () => {
  const one = deploy("one")
  const cut: Answer = () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("<!doctype html>")) } }))
  jest.useFakeTimers()
  try {
    using phone = await worker(cut)
    const first = await phone.navigate().response
    const { value } = await first!.body!.getReader().read()
    expect(new TextDecoder().decode(value)).toBe("<!doctype html>")
    phone.network.answer = serving(one)
    await phone.navigate().done
    phone.network.answer = cut
    const opening = phone.navigate()
    await pass(1_500)
    expect(await text(opening)).toBe(one.document)
  } finally {
    jest.useRealTimers()
  }
})

test("storage that never answers leaves the page and its script to the host, and with nothing kept the host's error shows", async () => {
  const one = deploy("one")
  using phone = await worker(() => new Response("down", { status: 503 }))
  expect((await phone.navigate().response)?.status).toBe(503)
  phone.memory.state.silent = true
  phone.network.answer = serving(one)
  expect(await text(phone.navigate())).toBe(one.document)
  // A worker that started after the document has nothing in hand.
  phone.network.answer = silence
  phone.navigate()
  phone.network.answer = serving(one)
  jest.useFakeTimers()
  try {
    const script = phone.load(one.path)
    await pass(1_500)
    expect(await text(script)).toBe(one.script)
  } finally {
    jest.useRealTimers()
  }
})

test("a worker that takes over keeps the page, also after an earlier worker, without holding up an opening, and answers for nothing but the page and its script", async () => {
  using phone = await worker(serving(deploy("one")))
  phone.network.answer = silence
  await phone.dispatch("activate", {}).done
  phone.network.answer = serving(deploy("one"))
  await phone.dispatch("activate", {}).done
  await settle()
  expect(phone.memory.entries("flywheel-page")).toHaveLength(1)
  for (const path of ["/local", "/local/", "/icon-192.png", "/sw.js", "https://relay.test/"]) {
    expect(phone.navigate(path).response).toBeUndefined()
    expect(phone.load(path).response).toBeUndefined()
  }
  // The start watch asks this to learn whether the real host answers.
  expect(phone.load("/").response).toBeUndefined()
})
