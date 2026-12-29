import { describe, expect, test } from "bun:test"
import { runInNewContext } from "node:vm"

import pageScript from "../../../../src/orchestration/app-service/account/web-serving/hub.page.js" with { type: "text" }

const KEY = "k".repeat(48)

interface View {
  readonly picker?: string
  readonly title?: string
  readonly body?: string
  readonly next?: string
  readonly link?: string
}

interface PageEvent {
  readonly preventDefault?: () => void
  readonly target?: { readonly closest: (selector: string) => { readonly value?: string; readonly id?: string } | null }
}

/** What the service answers a request: a status, and a view or a key. No
 *  answer is a service that is not there. */
type Answer = { readonly status: number; readonly view?: View; readonly text?: string } | undefined

/** Loads the page's script in a tab at `hash`, over the storage of its browser
 *  and a service that answers `path` with `answers`. The page element records
 *  each body that is put in it; a real browser proves how it is put there. */
function openPage(hash: string, storage: Map<string, string>, answers: (path: string, credential: string) => Answer | Promise<Answer>) {
  const events: string[] = []
  const listeners = new Map<string, (event: PageEvent) => void>()
  const timers = new Map<number, () => void>()
  const root = {
    mountPicker(_root: HTMLElement, _post: (path: string, init: RequestInit) => Promise<Response>, close: () => void) {
      listeners.set("back", close)
      return () => { listeners.delete("back") }
    },
  }
  let timerId = 0
  const location = {
    hash,
    assign: (url: string) => { events.push(`assign ${url}`) },
    replace: (url: string) => { events.push(`replace ${url}`) },
  }
  runInNewContext(pageScript, {
    URLSearchParams,
    location,
    history: { replaceState: (_state: null, _title: string, url: string) => { location.hash = ""; events.push(`address ${url}`) } },
    localStorage: { getItem: (name: string) => storage.get(name) ?? null, setItem: (name: string, value: string) => { storage.set(name, value) } },
    document: {
      createElement: () => ({
        addEventListener(type: string, run: () => void) { if (type === "load") queueMicrotask(run) },
        remove() {},
      }),
      head: { append() {} },
      querySelector: (selector: string) => selector === "main"
        ? {
          addEventListener: (type: string, listener: (event: PageEvent) => void) => { listeners.set(type, listener) },
          cloneNode: () => ({ innerHTML: "" }),
          isEqualNode: (wanted: { readonly innerHTML: string }) => { events.push(`show ${wanted.innerHTML}`); return true },
        }
        : selector === "#root" ? root : { innerHTML: selector },
    },
    addEventListener: (type: string, listener: (event: PageEvent) => void) => { listeners.set(type, listener) },
    setTimeout: (run: () => void) => {
      timerId += 1
      timers.set(timerId, run)
      return timerId
    },
    clearTimeout: (id: number) => { timers.delete(id) },
    fetch: async (path: string, init: { readonly method: string; readonly headers: { readonly Authorization: string } }) => {
      const credential = init.headers.Authorization.replace("Bearer ", "")
      events.push(`${init.method} ${path} ${credential}`)
      const answer = await answers(path, credential)
      if (answer === undefined) throw new TypeError("Failed to fetch")
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.view, text: async () => answer.text }
    },
  })
  const settled = async (): Promise<readonly string[]> => {
    await Bun.sleep(0)
    return events.splice(0)
  }
  return {
    settled,
    dismiss(event: "back" | "pagehide") {
      listeners.get(event)?.({})
    },
    /** A second passes. */
    async tick() {
      const due = [...timers.values()]
      timers.clear()
      for (const run of due) run()
      return await settled()
    },
    async click(value: string) {
      listeners.get("click")?.({ target: { closest: () => ({ value }) } })
      return await settled()
    },
    async link(id: string) {
      listeners.get("click")?.({ preventDefault: () => { events.push("prevented") }, target: { closest: (selector) => selector === "li" ? { id } : selector === "a" ? {} : null } })
      return await settled()
    },
    async goTo(fragment: string) {
      location.hash = fragment
      listeners.get("hashchange")?.({})
      return await settled()
    },
  }
}

const service = (code: string) => (path: string, credential: string): Answer => {
  if (path === "/key") return credential === code ? { status: 200, text: KEY } : { status: 403 }
  return credential === KEY ? { status: 200, view: { title: "Flywheel", body: "the list" } } : { status: 403 }
}

describe("the hub's page", () => {
  test("Back from Add project resumes the changing list, but leaving the page does not", async () => {
    const next = "/projects?notice=removed"
    const visit = () => openPage("", new Map([["flywheel.hub.key.v1", KEY]]), (path) => {
      if (path === "/picker") return { status: 200, view: { picker: "/client" } }
      if (path === "/projects/a/forget") return { status: 200, view: { body: "closing", next } }
      if (path === next) return { status: 200, view: { body: "closed" } }
      return { status: 200, view: { body: "the list", next: "/projects" } }
    })
    const page = visit()
    await page.settled()
    expect(await page.click("/projects/a/forget")).toEqual([`POST /projects/a/forget ${KEY}`, "show closing"])
    expect(await page.click("/picker")).toEqual([`POST /picker ${KEY}`])
    expect(await page.tick()).toEqual([])
    page.dismiss("back")
    expect(await page.tick()).toEqual([`POST ${next} ${KEY}`, "show closed"])
    expect(await page.tick()).toEqual([])
    for (const back of [false, true]) {
      const leaving = visit()
      await leaving.settled()
      expect(await leaving.click("/picker")).toEqual([`POST /picker ${KEY}`])
      if (back) leaving.dismiss("back")
      leaving.dismiss("pagehide")
      expect(await leaving.tick()).toEqual([])
    }
  })

  test("exchanges the link's code for the key once, and the browser keeps the key for later tabs", async () => {
    const storage = new Map<string, string>()
    // The code leaves the address before anything is asked with it.
    expect(await openPage("#code=one", storage, service("one")).settled()).toEqual(["address /", "POST /key one", `POST /projects ${KEY}`, "show the list"])
    expect([...storage.values()]).toEqual([KEY])
    expect(await openPage("", storage, service("one")).settled()).toEqual(["address /", `POST /projects ${KEY}`, "show the list"])
    // A used or expired code changes nothing for a browser that holds the key.
    expect(await openPage("#code=used", storage, service("one")).settled()).toEqual(["address /", "POST /key used", `POST /projects ${KEY}`, "show the list"])
  })

  test("without a valid key asks for nothing about projects, and shows how to use the command until a link comes", async () => {
    const page = openPage("", new Map(), service("one"))
    expect(await page.settled()).toEqual(["address /", "show #usage"])
    expect(await page.goTo("#code=used")).toEqual(["address /", "POST /key used", "show #usage"])
    // A link opened in the tab that shows the instruction loads no page.
    expect(await page.goTo("#code=one")).toEqual(["address /", "POST /key one", `POST /projects ${KEY}`, "show the list"])
    expect(await openPage("", new Map([["flywheel.hub.key.v1", "old"]]), service("one")).settled()).toEqual(["address /", "POST /projects old", "show #usage"])
  })

  test("follows a start and goes to the project, so that Back returns to a list where the person chose it", async () => {
    const start: View = { title: "a", body: "starting", next: "/projects/a" }
    const answers: View[] = [start, start]
    const page = openPage("", new Map([["flywheel.hub.key.v1", KEY]]), () => ({ status: 200, view: answers.shift() ?? { link: "http://127.0.0.1:43110/#token=a" } }))
    expect(await page.settled()).toEqual(["address /", `POST /projects ${KEY}`, "show starting"])
    expect(await page.tick()).toEqual([`POST /projects/a ${KEY}`, "show starting"])
    expect(await page.tick()).toEqual([`POST /projects/a ${KEY}`, "replace http://127.0.0.1:43110/#token=a"])
    expect(await page.tick()).toEqual([])
    expect(await page.click("/projects/b/open")).toEqual([`POST /projects/b/open ${KEY}`, "assign http://127.0.0.1:43110/#token=a"])
    expect(await page.link("a")).toEqual(["prevented", `POST /projects/a ${KEY}`, "assign http://127.0.0.1:43110/#token=a"])
  })

  test("a choice wins over an answer that was on its way", async () => {
    const slow = Promise.withResolvers<Answer>()
    const views = new Map([["/projects", "the list"], ["/projects/a/open", "starting"]])
    let asked = 0
    const page = openPage("", new Map([["flywheel.hub.key.v1", KEY]]), (path) => {
      if (path === "/projects" && ++asked === 2) return slow.promise
      return { status: 200, view: { title: "", body: views.get(path), next: path } }
    })
    await page.settled()
    await page.tick()
    expect(await page.click("/projects/a/open")).toEqual([`POST /projects/a/open ${KEY}`, "show starting"])
    slow.resolve({ status: 200, view: { title: "", body: "the old list", next: "/projects" } })
    expect(await page.settled()).toEqual([])
    expect(await page.tick()).toEqual([`POST /projects/a/open ${KEY}`, "show starting"])
  })

  test("says that the service does not answer, continues when it does, and never repeats a choice by itself", async () => {
    let answer: Answer = { status: 200, view: { title: "", body: "starting", next: "/projects/a" } }
    const page = openPage("", new Map([["flywheel.hub.key.v1", KEY]]), () => answer)
    await page.settled()
    answer = undefined
    expect(await page.tick()).toEqual([`POST /projects/a ${KEY}`, "show #away"])
    answer = { status: 500 }
    expect(await page.tick()).toEqual([`POST /projects/a ${KEY}`, "show #away"])
    answer = { status: 200, view: { title: "", body: "the list" } }
    expect(await page.tick()).toEqual([`POST /projects/a ${KEY}`, "show the list"])
    answer = undefined
    expect(await page.click("/projects/a/forget")).toEqual([`POST /projects/a/forget ${KEY}`, "show #away"])
    expect(await page.tick()).toEqual([`POST /projects?notice=stale ${KEY}`, "show #away"])
  })
})
