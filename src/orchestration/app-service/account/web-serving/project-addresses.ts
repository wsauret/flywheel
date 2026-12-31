import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import type { Server } from "bun"

import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import type { AccountProject } from "../account-project-registry.js"
import { brandTileSvg } from "../../../../protocol/client/host/brand.js"
import { applyControlUiSecurityHeaders } from "./control-ui-csp.js"
import { isReadHttpMethod, respondPlainText } from "./control-ui-http-utils.js"
import { escapeHtml, projectStartingPage, projectStartRequest, renderFlywheelPage } from "./flywheel-page.js"
import { isServedHost, isServedOrigin, socketLane } from "./origin-check.js"

const log = Log.create({ service: "project-addresses" })

const HOSTNAME = "127.0.0.1"

/** A known project's state, as its address reads it. A project that holds
 *  its runtime, opening, open, or closing, owns its address or is about to:
 *  this binds a free address only for a project that holds nothing. */
export type ProjectAddressReading =
  | { readonly kind: "released" }
  | { readonly kind: "asleep" }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "held" }

export interface ProjectAddressOptions {
  readonly releasedElsewhere?: (id: ProjectId) => boolean
  readonly lane?: ServeLane
  /** Every known project, with the name its page shows and the port of its address. */
  readonly list: () => readonly AddressedProject[]
  /** The project while the lists show it. */
  readonly read: (id: ProjectId) => AddressedProject | undefined
  readonly reading: (id: ProjectId) => ProjectAddressReading
  /** Calls the listener with a project each time its reading, or whether the lists show it, can have changed. */
  readonly watch: (listener: (id: ProjectId) => void) => () => void
  /** Starts the project. A failure shows in the reading, so this never throws. */
  readonly wake: (id: ProjectId) => void
  /** The project list, which a failed project's page links to for a retry. */
  readonly hubOrigin: string
}

type AddressedProject = Pick<AccountProject, "id" | "label" | "address">

export interface ProjectAddresses {
  /** The origin this answers a project's address at, while it keeps it. */
  readonly origin: (id: ProjectId) => string | undefined
  /** Lets go of one project's address: for the project's own endpoint, which
   *  binds it next, or for a project that left the registry. */
  readonly release: (id: ProjectId) => void
  /** Lets go of every address at once, for a successor to bind. */
  readonly stop: () => void
}

/** Keeps every known project's own address answering while the project is
 *  not open (PI-LOCAL-002). A project's browser endpoint listens only while
 *  the project is open, so without this a bookmark of an asleep project, and
 *  a tab left open across a restart of the account service, would reach
 *  nothing. A page load there, or a client of the page that knocks at the
 *  socket, starts the project. The address keeps answering while the project
 *  opens, and the project's endpoint takes it over when it binds, so the
 *  page's next poll lands on the client at the same address. */
export function keepProjectAddresses(options: ProjectAddressOptions): ProjectAddresses {
  const servers = new Map<ProjectId, Server<undefined>>()
  const refused = new Set<ProjectId>()
  let stopped = false
  const icon = brandTileSvg(512, { corners: "rounded" })

  const release = (id: ProjectId): void => {
    const server = servers.get(id)
    if (server === undefined) return
    servers.delete(id)
    server.stop(true)
  }
  const hold = ({ id, address: { port } }: AddressedProject): void => {
    if (stopped || servers.has(id)) return
    const { kind } = options.reading(id)
    if (kind === "held" || kind === "released") return
    let server: Server<undefined>
    try {
      server = Bun.serve({ hostname: HOSTNAME, port, fetch: (request) => answer(request, id, `http://${HOSTNAME}:${server.port}`) })
    } catch (error) {
      // Another program, or another lane's service, holds the port. The
      // project still binds an address of its own when it opens.
      if (!refused.has(id)) log.info("a project's address is held by another program", { projectId: id, port, code: errnoCode(error) })
      refused.add(id)
      return
    }
    refused.delete(id)
    servers.set(id, server)
  }
  const answer = (request: Request, id: ProjectId, origin: string): Response => {
    const headers = applyControlUiSecurityHeaders(new Headers())
    headers.set("Cache-Control", "no-store")
    // Another site may not start a project by pointing at its address, nor by pointing its own name at the machine.
    if (!isServedHost(request.headers, origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") return respondPlainText(403, "Forbidden", headers)
    const url = new URL(request.url)
    if (url.pathname === "/account" || url.pathname.startsWith("/account/")) return respondPlainText(403, "Forbidden", headers)
    if (url.pathname === "/icon.svg" && isReadHttpMethod(request.method)) {
      headers.set("Content-Type", "image/svg+xml")
      return new Response(icon, { headers })
    }
    const reading = options.reading(id)
    // A browser loads a page asking for HTML by name; a script or an image
    // asks for anything, and starts nothing.
    const lane = socketLane(url)
    const page = isReadHttpMethod(request.method) && lane === undefined && /\btext\/html\b/.test(request.headers.get("Accept") ?? "")
    const name = escapeHtml(options.read(id)?.label ?? "This project")
    const socket = lane !== undefined && isServedOrigin(request.headers.get("Origin"), origin)
    const stale = socket && (lane === null ? options.releasedElsewhere?.(id) : lane !== options.lane)
    const continuation = projectStartRequest(request, url, options.lane)
    if (reading.kind === "released" || stale || continuation === "other") {
      return respondPlainText(409, "Project released", headers)
    }
    if (continuation && reading.kind !== "failed") return new Response(null, { status: 204, headers })
    if (reading.kind === "failed") {
      if (!page && !continuation) return respondPlainText(503, `The project did not open: ${reading.error}`, headers)
      headers.set("Content-Type", "text/html; charset=utf-8")
      return new Response(renderFlywheelPage({
        title: `${name} | Flywheel`,
        style: "main{max-width:42ch}h1{font-size:15px}",
        body: `<h1>${name}</h1><p role="alert">${escapeHtml(reading.error)}</p><p><a href="${escapeHtml(options.hubOrigin)}/">Open the project list to retry.</a></p>`,
      }), { status: 503, headers })
    }
    // The page's own client knocks at the socket when it reattaches, and the
    // browser names the page's origin there, so that knock is the client
    // asking for its project.
    if (page || socket) options.wake(id)
    if (page) return projectStartingPage(headers, options.lane, `${name} | Flywheel`, `Starting ${name}.`)
    headers.set("Retry-After", "1")
    return respondPlainText(503, "The project is starting. Try again shortly.", headers)
  }

  const unwatch = options.watch((id) => {
    const { kind } = options.reading(id)
    if (kind === "released") return release(id)
    if (kind === "held") return
    const project = options.read(id)
    if (project !== undefined) hold(project)
    // The lists also leave out a project whose folder is gone, and after an
    // open failed for that reason, the address is where its page says so.
    else if (kind === "asleep") release(id)
  })
  // The account service that these readings ask is composed once this call has returned.
  queueMicrotask(() => { for (const project of options.list()) hold(project) })
  return {
    origin: (id) => {
      const server = servers.get(id)
      return server === undefined ? undefined : `http://${HOSTNAME}:${server.port}`
    },
    release,
    stop: () => {
      stopped = true
      unwatch()
      // A Map skips entries deleted while it iterates, so release can delete.
      for (const id of servers.keys()) release(id)
    },
  }
}
