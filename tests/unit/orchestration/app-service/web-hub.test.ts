import { describe, expect, spyOn, test } from "bun:test"
import { statSync } from "node:fs"
import { join } from "node:path"

import {
  createAccountHubHandler,
  startAccountHub,
  type AccountHubOptions,
  type AccountHubProject,
} from "../../../../src/orchestration/app-service/account/web-serving/hub"
import { createHubKey } from "../../../../src/orchestration/app-service/account/web-serving/hub-key"
import { brandTileSvg } from "../../../../src/protocol/client/host/brand"
import { temporaryDirectories } from "../../../helpers/directories"

const ORIGIN = "http://127.0.0.1:41000"
const temporary = temporaryDirectories()

const asleep = (id: string, label = id): AccountHubProject => ({ id, label, projectRoot: `/work/${label}`, state: "asleep" })
const opened = (id: string, label = id): AccountHubProject => ({ id, label, projectRoot: `/work/${label}`, state: "open", link: `http://127.0.0.1:43110/#token=${id}` })

/** The hub over the projects a test holds, the key a browser got from a code
 *  of the web command, and what the hub did. */
async function harness(initial: readonly AccountHubProject[], actions: Partial<Pick<AccountHubOptions, "openProject" | "forgetProject" | "projectOffers" | "assets">> = {}) {
  const state = { projects: initial }
  const opens: string[] = []
  const forgotten: string[] = []
  const key = createHubKey(join(temporary("flywheel-hub-"), "hub.web-token"))
  const handler = createAccountHubHandler({
    lane: "installed",
    key,
    projectOffers: actions.projectOffers,
    assets: actions.assets,
    listProjects: async () => state.projects,
    openProject: async (id, explicitOpen) => {
      opens.push(id)
      return await actions.openProject?.(id, explicitOpen) ?? ""
    },
    forgetProject: async (id) => {
      forgotten.push(id)
      state.projects = state.projects.filter((project) => project.id !== id)
      return "removed"
    },
  }, ORIGIN)
  const post = (path: string, headers: { readonly [name: string]: string }) => handler(new Request(`${ORIGIN}${path}`, { method: "POST", headers }))
  const browser = { Host: "127.0.0.1:41000", Origin: ORIGIN }
  const held = await (await post("/key", { ...browser, Authorization: `Bearer ${await key.mintCode()}` })).text()
  return {
    state, opens, forgotten, key, handler, post, held,
    browser: { ...browser, Authorization: `Bearer ${held}` },
    get: (path = "/", headers: { readonly [name: string]: string } = {}) => handler(new Request(`${ORIGIN}${path}`, { headers: { Host: browser.Host, ...headers } })),
    /** What the page of a browser with the key gets when it asks for `path`. */
    async view(path: string): Promise<{ readonly title?: string; readonly body: string; readonly next?: string; readonly link?: string }> {
      const response = await post(path, this.browser)
      expect(response.status).toBe(200)
      return { body: "", ...await response.json() }
    },
  }
}

describe("what the hub tells a browser that the web command did not open", () => {
  test("the page is the same for every request, and names no project, path or link", async () => {
    const hub = await harness([opened("a", "alpha"), asleep("b", "beta")])
    const page = await (await hub.get()).text()
    expect(page).toContain("Run <code>flywheel web</code> in a terminal on this machine. It opens this page with your projects.")
    const visitors: ReadonlyArray<{ readonly [name: string]: string }> = [{ Host: "evil.example" }, { Host: "evil.example", Origin: "http://evil.example" }, hub.browser]
    for (const headers of visitors) {
      expect(await (await hub.get("/?notice=removed", headers)).text()).toBe(page)
    }
    expect(page).not.toMatch(/alpha|beta|\/work|token=/)
    hub.state.projects = [asleep("c", "gamma")]
    const response = await hub.get()
    expect(await response.text()).toBe(page)
    expect(response.headers.get("Set-Cookie")).toBeNull()
    expect(hub.opens).toEqual([])
  })

  test("every request about projects needs the key, the exact host and the exact origin, and a refusal does nothing", async () => {
    const hub = await harness([opened("a", "alpha"), asleep("b", "beta")])
    const { Authorization: _held, ...withoutKey } = hub.browser
    const refused = {
      "no key": withoutKey,
      "a wrong key": { ...hub.browser, Authorization: `Bearer ${"0".repeat(48)}` },
      "a key that is not a bearer": { ...hub.browser, Authorization: hub.held },
      "the key in a cookie": { ...withoutKey, Cookie: `flywheel_hub=${hub.held}` },
      "a foreign host": { ...hub.browser, Host: "evil.example" },
      "a foreign host at the port": { ...hub.browser, Host: "evil.example:41000" },
      "another port": { ...hub.browser, Host: "127.0.0.1:41001" },
      "a foreign origin": { ...hub.browser, Origin: "http://evil.example" },
      "another local origin": { ...hub.browser, Origin: "http://127.0.0.1:3000" },
      "no origin": { Host: hub.browser.Host, Authorization: hub.browser.Authorization },
    }
    const page = await (await hub.get()).text()
    for (const [why, headers] of Object.entries(refused)) {
      for (const path of ["/picker", "/offers", "/projects/a/new", "/projects", "/projects?notice=removed", "/projects/a", "/projects/b/open", "/projects/b/forget"]) {
        const response = await hub.post(path, headers)
        expect({ why, path, status: response.status, body: await response.text() }).toEqual({ why, path, status: 403, body: page })
      }
    }
    expect(hub.opens).toEqual([])
    expect(hub.forgotten).toEqual([])
    // A plain read reaches none of them, with or without the key.
    for (const path of ["/picker", "/offers", "/projects/a/new", "/projects", "/projects/a", "/projects/b/open", "/projects/b/forget", "/key"]) {
      expect((await hub.get(path, hub.browser)).status).toBe(405)
    }
    expect((await hub.get("/projects/a/status")).status).toBe(404)
    expect(hub.opens).toEqual([])
  })
})

describe("the code that the web command gives", () => {
  test("lets one browser in once, and only from the hub's own page", async () => {
    const hub = await harness([])
    const code = await hub.key.mintCode()
    const other = await hub.key.mintCode()
    const bearer = { Host: hub.browser.Host, Origin: ORIGIN, Authorization: `Bearer ${code}` }
    expect((await hub.post("/key", { ...bearer, Host: "evil.example" })).status).toBe(403)
    expect((await hub.post("/key", { ...bearer, Origin: "http://evil.example" })).status).toBe(403)
    expect((await hub.post("/key", hub.browser)).status).toBe(403)
    const answer = await hub.post("/key", bearer)
    expect({ status: answer.status, key: await answer.text(), cached: answer.headers.get("Cache-Control") }).toEqual({ status: 200, key: hub.held, cached: "no-store" })
    expect((await hub.post("/key", bearer)).status).toBe(403)
    // A code is not the key, and using one leaves the others.
    expect((await hub.post("/projects", { ...bearer, Authorization: `Bearer ${other}` })).status).toBe(403)
    expect((await hub.post("/key", { ...bearer, Authorization: `Bearer ${other}` })).status).toBe(200)
  })

  test("expires after minutes, and the key outlives the service in an owner-only file", async () => {
    const path = join(temporary("flywheel-hub-key-"), "serve", "hub.web-token")
    let now = 1_000
    const first = createHubKey(path, () => now)
    const [early, late, last] = [await first.mintCode(), await first.mintCode(), await first.mintCode()]
    now += 5 * 60_000 - 1
    const key = await first.redeem(early)
    expect(key).toMatch(/^[0-9a-f]{48}$/)
    now += 1
    expect(await first.redeem(late)).toBeUndefined()
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)

    const next = createHubKey(path)
    expect(await next.admits(key)).toBe(true)
    expect(await next.admits(undefined)).toBe(false)
    // The codes of the service that ended are gone with it.
    expect(await next.redeem(last)).toBeUndefined()
    expect(await next.redeem(await next.mintCode())).toBe(key)
  })
})

describe("the list", () => {
  test("shows each state, tells two projects of one name apart, and follows a state that changes", async () => {
    const hub = await harness([
      { id: "a", label: "app", projectRoot: "/one/app", state: "starting" },
      { id: "b", label: "app", projectRoot: "/two/app", state: "failed", error: "release <failed>" },
      { id: "c", label: "closing", projectRoot: "/three/closing", state: "closing" },
      { id: "d", label: "<delta>", projectRoot: "/four/delta", state: "unavailable", error: "browser could not start" },
      asleep("e", "echo"),
      opened("f", "foxtrot"),
    ])
    const { title, body, next } = await hub.view("/projects")
    expect({ title, next }).toEqual({ title: "Flywheel", next: "/projects" })
    expect(body).toContain('<span class="path" title="/one/app">/one/app</span>')
    expect(body).toContain('<span class="path" title="/two/app">/two/app</span>')
    expect([...body.matchAll(/<span class="state">([^<]+)<\/span>/g)].map(match => match[1])).toEqual(["starting", "closing", "asleep"])
    expect(body).toContain('aria-label="Open app (/one/app)" disabled aria-disabled="true">')
    expect(body).toContain('aria-label="Open closing" disabled aria-disabled="true">')
    expect(body).toContain('value="/projects/b/open" aria-label="Retry app (/two/app)">Retry</button>')
    expect(body).toContain('<span role="alert">release &lt;failed&gt;</span>')
    expect(body).toContain('value="/projects/d/open" aria-label="Retry &lt;delta&gt;">Retry</button>')
    expect(body).toContain('value="/projects/e/open" aria-label="Open echo"><span aria-hidden="true">→</span></button>')
    expect(body).toContain('href="http://127.0.0.1:43110/#token=f" aria-label="Open foxtrot"><span aria-hidden="true">→</span></a>')
    // Only an asleep or failed project can go.
    expect([...body.matchAll(/value="\/projects\/(\w)\/forget" aria-label="([^"]+)"/g)].map((match) => [match[1], match[2]])).toEqual([
      ["b", "Remove app (/two/app) from this list"], ["e", "Remove echo from this list"],
    ])
    expect(body).not.toMatch(/<(?:a|button) [^>]*>(?:(?!<\/a>|<\/button>).)*<button /)

    hub.state.projects = [asleep("e", "echo"), opened("f", "foxtrot")]
    expect((await hub.view("/projects")).next).toBeUndefined()
    expect(hub.opens).toEqual([])
  })

  test("with no known project says how to add one", async () => {
    const hub = await harness([], {
      projectOffers: () => ({ read: async () => [], add: async () => { throw new Error("unexpected add") } }),
      assets: { prepare: () => ({ kind: "resolved", root: "/scratch", identity: "a".repeat(64) }), openable: async () => {} },
    })
    const view = await hub.view("/projects")
    expect(view.body).toContain("A project is a folder. You can have several.")
    expect(view.body).toContain('value="/picker">Add project</button>')
    expect(await hub.view("/picker")).toMatchObject({ picker: "/client/" + "a".repeat(64) + "/local/webview" })
    const response = await hub.handler(new Request(ORIGIN + "/offers", {
      method: "POST", headers: { ...hub.browser, "X-Flywheel-Client": crypto.randomUUID() }, body: JSON.stringify({ kind: "read" }),
    }))
    expect(await response.json()).toEqual([])
    expect(hub.opens).toEqual([])
    expect(view.next).toBeUndefined()
  })

  test("removes an asleep or failed project, and then starts nothing by itself", async () => {
    const hub = await harness([asleep("a", "alpha"), opened("b", "beta"), { ...asleep("c", "gamma"), state: "failed", error: "could not start" }, { ...asleep("d", "delta"), state: "unavailable", error: "no page" }])
    for (const id of ["b", "d"]) expect((await hub.view(`/projects/${id}/forget`)).body).toContain("That project is in use")
    expect((await hub.view("/projects/missing/forget")).body).toContain("no longer on this list")
    expect(hub.forgotten).toEqual([])

    const removed = await hub.view("/projects/a/forget")
    expect(removed.body).toContain("Removed the project from this list.")
    expect(removed.body).not.toContain("alpha")
    await hub.view("/projects/c/forget")
    expect(hub.forgotten).toEqual(["a", "c"])

    // The one project that remains sleeps, and a list where a person just
    // acted leaves it asleep, also while it still follows a change.
    hub.state.projects = [asleep("e"), { ...asleep("f"), state: "closing" }]
    const following = await hub.view("/projects/e/forget")
    expect(following.next).toBe("/projects?notice=removed")
    hub.state.projects = [asleep("f")]
    expect((await hub.view(following.next ?? "")).body).toContain('aria-label="Open f"')
    expect((await hub.view("/projects?notice=stale")).body).toContain("The project list was out of date")
    expect(hub.opens).toEqual([])
  })
})

describe("opening a project", () => {
  test("follows the start in Flywheel's look, starts it once, and then gives its link", async () => {
    const start = Promise.withResolvers<string>()
    const hub = await harness([asleep("a", "alpha & co"), asleep("b")], { openProject: () => start.promise })
    const view = await hub.view("/projects/a/open")
    expect({ title: view.title, next: view.next }).toEqual({ title: "alpha & co | Flywheel", next: "/projects/a" })
    expect(view.body).toStartWith('<div class="card" role="status" aria-label="Starting Flywheel">')
    expect(view.body).toContain(brandTileSvg(96, { corners: "rounded", markClass: "brand-mark" }))
    expect(view.body).toContain("Opening alpha &amp; co.")
    // The view that follows is the same text, so the page changes nothing on the screen.
    expect(await hub.view("/projects/a")).toEqual(view)
    await hub.view("/projects/a/open")
    expect(hub.opens).toEqual(["a"])
    expect((await hub.view("/projects")).body).toContain('aria-label="Open alpha &amp; co" disabled')

    hub.state.projects = [{ ...asleep("a", "alpha & co"), state: "closing" }, asleep("b")]
    const closing = await hub.view("/projects/a")
    expect(closing.body).toContain('aria-label="Closing Flywheel"')
    expect(closing.body).toContain("Closing alpha &amp; co.")

    hub.state.projects = [opened("a"), asleep("b")]
    start.resolve("")
    expect(await hub.view("/projects/a")).toEqual({ body: "", link: "http://127.0.0.1:43110/#token=a" })
    expect((await hub.view("/projects/missing")).body).toContain("no longer on this list")
    expect(hub.opens).toEqual(["a"])
  })

  test("only the Open button can reopen a released project, not a refresh or a pending redirect", async () => {
    const attempts: (boolean | undefined)[] = []
    const hub = await harness([{ ...asleep("a"), released: true }], {
      openProject: async (_id, explicitOpen) => { attempts.push(explicitOpen); return "" },
    })
    for (const path of ["/projects", "/projects/a"]) {
      expect((await hub.view(path)).body).toContain('aria-label="Open a"')
    }
    expect(hub.opens).toEqual([])
    await hub.view("/projects/a/open")
    hub.state.projects = [asleep("a")]
    await hub.view("/projects")
    expect(attempts).toEqual([true, false])
  })

  test("the only known project opens or starts by itself, also after the service that was starting it is gone", async () => {
    const hub = await harness([opened("a")])
    expect((await hub.view("/projects")).link).toBe("http://127.0.0.1:43110/#token=a")
    hub.state.projects = [asleep("a")]
    expect((await hub.view("/projects")).next).toBe("/projects/a")
    expect(hub.opens).toEqual(["a"])

    const successor = await harness([asleep("a")])
    expect((await successor.view("/projects/a")).body).toContain("Opening a.")
    expect(successor.opens).toEqual(["a"])
  })

  test.each(["failed", "unavailable"] as const)("a project that ends %s returns to the list with the cause and Retry, and the address retries a failed one once", async (state) => {
    const hub = await harness([asleep("a", "alpha")], {
      openProject: async () => {
        hub.state.projects = [{ ...asleep("a", "alpha"), state, error: "could not start" }]
        throw new Error("could not start")
      },
    })
    const expectList = (view: Awaited<ReturnType<typeof hub.view>>): void => {
      expect(view.body).toContain("The project did not start.")
      expect(view.body).toContain('<span role="alert">could not start</span>')
      expect(view.body).toContain('aria-label="Retry alpha"')
      // Nothing follows, so nothing retries again.
      expect(view.next).toBeUndefined()
    }
    await hub.view("/projects")
    await Promise.resolve()
    expectList(await hub.view("/projects/a"))
    expect(hub.opens).toEqual(["a"])

    await hub.view("/projects")
    await Promise.resolve()
    // A page that cannot be served is no failed start: the list shows it at once.
    expect(hub.opens).toEqual(state === "failed" ? ["a", "a"] : ["a"])
    expectList(await hub.view("/projects/a"))
  })
})

describe("the hub's browser posture", () => {
  test("serves the page's files with one policy, and the length of GET to HEAD", async () => {
    const hub = await harness([])
    const page = await hub.get()
    expect(await page.text()).toContain('<link rel="icon" href="/icon.svg" type="image/svg+xml">')
    expect(page.headers.get("Content-Security-Policy")).toContain("script-src 'self'")
    const icon = await hub.get("/icon.svg")
    expect(icon.headers.get("Content-Type")).toBe("image/svg+xml")
    expect(await icon.text()).toBe(brandTileSvg(512, { corners: "rounded" }))
    expect((await hub.post("/icon.svg", hub.browser)).status).toBe(405)
    expect((await hub.get("/missing")).status).toBe(404)
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: hub.handler })
    try {
      for (const path of ["/icon.svg", "/hub.js", "/"]) {
        const got = await fetch(`http://127.0.0.1:${server.port}${path}`)
        const head = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: "HEAD" })
        expect(head.status).toBe(200)
        expect(head.headers.get("Content-Length")).toBe(String(new TextEncoder().encode(await got.text()).byteLength))
      }
    } finally {
      server.stop(true)
    }
  })
})

describe("the hub's fixed port", () => {
  // Bun.serve stands in for the bind, because the lanes' fixed ports belong
  // to the services that run on this machine.
  test("throws every other bind error unchanged", () => {
    for (const other of [Object.assign(new Error("Failed to start server"), { code: "EACCES" }), new Error("Failed to start server"), "EADDRINUSE"]) {
      const bind = spyOn(Bun, "serve").mockImplementation(() => { throw other })
      let thrown: unknown
      try {
        startAccountHub({ lane: "installed", listProjects: async () => [], openProject: async () => "", forgetProject: async () => "removed", key: createHubKey("/scratch/hub.web-token") })
      } catch (error) {
        thrown = error
      } finally {
        bind.mockRestore()
      }
      expect(thrown).toBe(other)
    }
  })

  test.each([["installed", 41000], ["dev", 40999]] as const)("the %s lane's hub fails with its own port as the refusal when another program holds that port", (lane, port) => {
    const message = `Failed to start server. Is port ${port} in use?`
    const bind = spyOn(Bun, "serve").mockImplementation(() => { throw Object.assign(new Error(message), { code: "EADDRINUSE" }) })
    try {
      expect(() => startAccountHub({ lane, listProjects: async () => [], openProject: async () => "", forgetProject: async () => "removed", key: createHubKey("/scratch/hub.web-token") }))
        .toThrow(expect.objectContaining({ name: "ServeStartupFailure", message, refusal: { kind: "port-in-use", port } }))
    } finally {
      bind.mockRestore()
    }
  })
})
