import { afterEach, describe, expect, test } from "bun:test"

import type { ProjectId } from "../../../../src/infra/projects/project-records.js"
import { keepProjectAddresses, type ProjectAddresses, type ProjectAddressReading } from "../../../../src/orchestration/app-service/account/web-serving/project-addresses.js"
import { projectAt } from "../../../helpers/directories.js"

const APP = projectAt("app-1")
const HUB = "http://127.0.0.1:41000"

const kept: ProjectAddresses[] = []
afterEach(() => { for (const addresses of kept.splice(0)) addresses.stop() })

/** One known project whose reading the test sets, an address on an
 *  ephemeral port, and a record of every wake. */
function harness(initial: ProjectAddressReading = { kind: "asleep" }, lane: "installed" | "dev" = "installed", port = 0) {
  let reading = initial
  let listed = true
  let label = "app <one>"
  const project = () => ({ id: APP, label, address: { name: "/scratch/app", port } })
  const listeners = new Set<(id: ProjectId) => void>()
  const wakes: string[] = []
  const addresses = keepProjectAddresses({
    list: () => listed ? [project()] : [],
    read: () => listed ? project() : undefined,
    reading: () => reading,
    watch: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    wake: (id) => { wakes.push(id) },
    lane,
    hubOrigin: HUB,
  })
  kept.push(addresses)
  return {
    addresses,
    wakes,
    rename(next: string) { label = next },
    set(next: ProjectAddressReading, shown = true) {
      reading = next
      listed = shown
      for (const listener of listeners) listener(APP)
    },
    async origin(): Promise<string> {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const origin = addresses.origin(APP)
        if (origin !== undefined) return origin
        await Bun.sleep(1)
      }
      throw new Error("the address was never held")
    },
  }
}

const page = (origin: string, path = "/session/abc", site?: string) =>
  fetch(`${origin}${path}`, { headers: { Accept: "text/html", ...(site === undefined ? {} : { "Sec-Fetch-Site": site }) } })

describe("a known project's address while the project is not open", () => {
  test("an asleep project rejects a cross-site visit but starts once for a bookmark and polls without waking a successor", async () => {
    const project = harness()
    const origin = await project.origin()
    expect((await page(origin, "/", "cross-site")).status).toBe(403)
    expect(project.wakes).toEqual([])

    const response = await page(origin, "/session/abc?view=chat")
    const body = await response.text()
    expect(response.status).toBe(503)
    expect(response.headers.get("Retry-After")).toBe("1")
    expect(body).not.toContain(`http-equiv="refresh"`)
    expect(body).toContain("Starting app &lt;one&gt;.")
    expect(response.url).toBe(`${origin}/session/abc?view=chat`)
    const paths: (string | null)[] = []
    new HTMLRewriter().on("script", {
      element(element) {
        // oxlint-disable-next-line unicorn/prefer-dom-node-dataset -- HTMLRewriter elements have no dataset.
        paths.push(element.getAttribute("data-start"))
      },
    }).transform(body)
    const [path] = paths
    expect(path).toBe("/starting/installed")
    const retry = () => fetch(`${origin}${path}`, { method: "POST" })
    expect((await retry()).status).toBe(204)
    project.set({ kind: "failed", error: "The project did not start." })
    expect(await (await retry()).text()).toContain("The project did not start.")
    expect(project.wakes).toEqual([APP])

    project.set({ kind: "released" })
    const successor = harness({ kind: "asleep" }, "dev", Number(new URL(origin).port))
    expect(await successor.origin()).toBe(origin)
    expect((await retry()).status).toBe(409)
    expect(successor.wakes).toEqual([])
    expect((await page(origin)).status).toBe(503)
    expect(successor.wakes).toEqual([APP])
  })

  test("a page loaded after the project got another name shows that name at the same address", async () => {
    const project = harness()
    const origin = await project.origin()
    project.rename("renamed")
    project.set({ kind: "asleep" })
    expect(await (await page(origin)).text()).toContain("Starting renamed.")
  })

  test("account requests never wake a dormant project or disclose its failure", async () => {
    const project = harness()
    const origin = await project.origin()
    const post = () => fetch(`${origin}/account/installed/feed`, { method: "POST", headers: { Origin: origin } })
    const visit = await page(origin, "/account/installed/open")
    const unknown = await page(origin, "/account/unknown")
    project.set({ kind: "failed", error: "Private failure in /scratch/app" })
    const failed = await post()
    expect([visit.status, unknown.status, project.wakes, failed.status, await failed.text()]).toEqual([403, 403, [], 403, "Forbidden"])
  })

  test("a request for another host or port starts nothing and learns nothing of the project", async () => {
    const project = harness()
    const origin = await project.origin()
    for (const Host of ["evil.example", `evil.example:${new URL(origin).port}`, "127.0.0.1", "127.0.0.1:1", `localhost:${new URL(origin).port}`]) {
      const response = await fetch(`${origin}/`, { headers: { Host, Accept: "text/html", "Sec-Fetch-Site": "same-origin" } })
      expect({ Host, status: response.status, body: await response.text() }).toEqual({ Host, status: 403, body: "Forbidden" })
    }
    expect(project.wakes).toEqual([])
  })

  test("the page's own client knocking at the socket starts the project, and another origin does not", async () => {
    const project = harness()
    const origin = await project.origin()
    expect((await fetch(`${origin}/socket`, { method: "POST", headers: { Origin: "http://127.0.0.1:1" } })).status).toBe(503)
    expect((await fetch(`${origin}/client/x/app.js`)).status).toBe(503)
    expect(project.wakes).toEqual([])
    expect((await fetch(`${origin}/socket`, { method: "POST", headers: { Origin: origin } })).status).toBe(503)
    expect(project.wakes).toEqual([APP])
  })

  test("a released address is free for another lane and a stale tab cannot wake the new listener", async () => {
    const former = harness()
    const origin = await former.origin()
    const probe = (lane: string) => fetch(`${origin}/socket/${lane}`, { method: "POST", headers: { Origin: origin } })
    former.set({ kind: "released" })
    expect(former.addresses.origin(APP)).toBeUndefined()
    await expect(probe("installed")).rejects.toThrow()
    expect(former.wakes).toEqual([])

    const successor = harness({ kind: "asleep" }, "dev", Number(new URL(origin).port))
    expect(await successor.origin()).toBe(origin)
    expect((await probe("installed")).status).toBe(409)
    expect((await fetch(`${origin}/socket?lane=installed`, { method: "POST", headers: { Origin: origin } })).status).toBe(409)
    expect(successor.wakes).toEqual([])
    expect((await probe("dev")).status).toBe(503)
    expect(successor.wakes).toEqual([APP])
  })

  test("a project that failed to open says why and links to the list, without starting again", async () => {
    const project = harness({ kind: "failed", error: "The executor <exited>." })
    const origin = await project.origin()
    const body = await (await page(origin)).text()
    expect(body).toContain("The executor &lt;exited&gt;.")
    expect(body).toContain(`<a href="${HUB}/">Open the project list to retry.</a>`)
    expect(body).not.toContain("http-equiv")
    expect(project.wakes).toEqual([])
  })

  test("the project's endpoint takes the address over, and the address answers again once the project closes", async () => {
    const project = harness()
    const origin = await project.origin()
    project.set({ kind: "held" })
    expect(project.addresses.origin(APP)).toBe(origin)
    project.addresses.release(APP)
    expect(project.addresses.origin(APP)).toBeUndefined()
    await expect(fetch(origin)).rejects.toThrow()
    project.set({ kind: "asleep" })
    expect(await project.origin()).toStartWith("http://127.0.0.1:")
  })

  test("a project that left the list lets its address go, and answers again once it is listed", async () => {
    const project = harness()
    const origin = await project.origin()
    project.set({ kind: "asleep" }, false)
    expect(project.addresses.origin(APP)).toBeUndefined()
    await expect(fetch(origin)).rejects.toThrow()
    project.set({ kind: "asleep" })
    expect((await page(await project.origin())).status).toBe(503)
  })

  test("a project whose open failed because its folder is gone still says why at its address", async () => {
    const project = harness()
    const origin = await project.origin()
    project.set({ kind: "held" }, false)
    project.set({ kind: "failed", error: "The folder is gone." }, false)
    expect(await (await page(origin)).text()).toContain("The folder is gone.")
    expect(project.wakes).toEqual([])
  })

  test("a project that is open is never given an address, and stop lets every address go", async () => {
    const open = harness({ kind: "held" })
    await Bun.sleep(5)
    expect(open.addresses.origin(APP)).toBeUndefined()
    const asleep = harness()
    const origin = await asleep.origin()
    asleep.addresses.stop()
    asleep.set({ kind: "asleep" })
    await Bun.sleep(5)
    expect(asleep.addresses.origin(APP)).toBeUndefined()
    await expect(fetch(origin)).rejects.toThrow()
  })
})
