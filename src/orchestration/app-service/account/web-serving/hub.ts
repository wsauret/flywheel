import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { ACCOUNT_HUB_HOSTNAME, accountHubOrigin, accountHubPort } from "../../../../infra/platform/files/paths.js"
import { ADD_PROJECT_COPY, type ProjectOffers } from "../../../../protocol/client/projects/add-project.js"
import { brandTileSvg } from "../../../../protocol/client/host/brand.js"
import { distinguishingPath } from "../../../../protocol/client/format.js"
import type { ForgetProjectOutcome } from "../../../../protocol/runtime/account-attach.js"
import { ServeStartupFailure } from "../../../../protocol/runtime/serve-handshake.js"
import { browserOffers } from "./browser-sessions.js"
import type { ControlUiAssets } from "./control-ui-assets.js"
import { serveControlUiStatic } from "./control-ui-static.js"
import { applyControlUiSecurityHeaders } from "./control-ui-csp.js"
import { isReadHttpMethod } from "./control-ui-http-utils.js"
import { escapeHtml, renderFlywheelPage, renderLoadingCard, renderMessageCard } from "./flywheel-page.js"
import type { HubKey } from "./hub-key.js"
import pageScript from "./hub.page.js" with { type: "text" }
import { isServedHost, isServedOrigin } from "./origin-check.js"
import { bearerToken } from "./token-auth.js"

export interface Hub {
  /** The origin the hub answers at, which every link to it names. */
  readonly origin: string
  /** Whether this runtime currently serves the hub. */
  readonly held: () => boolean
  readonly stop: () => void
}

type AccountHubProjectState = "asleep" | "starting" | "closing" | "open" | "failed" | "unavailable"

export interface AccountHubProject {
  readonly id: string
  readonly label: string
  readonly projectRoot: string
  readonly released?: boolean
  readonly state: AccountHubProjectState
  readonly link?: string
  readonly error?: string
}

export interface AccountHubOptions {
  /** The lane whose fixed port and origin this hub serves. */
  readonly lane: ServeLane
  readonly listProjects: () => Promise<readonly AccountHubProject[]>
  readonly openProject: (id: string, explicitOpen?: boolean) => Promise<string>
  /** Removes one project from this copy’s list. Add project can still offer it. */
  readonly forgetProject: (id: string) => Promise<ForgetProjectOutcome>
  readonly key: HubKey
  readonly projectOffers?: (caller: string) => ProjectOffers
  readonly assets?: Pick<ControlUiAssets, "prepare" | "openable">
  readonly handoff?: (id: string, link: string, target?: { readonly kind: "new" }) => string
}

/** Starts the account-owned wake surface on its lane's fixed loopback
 *  address. When another program holds that port, it throws a
 *  `ServeStartupFailure` whose refusal is `{ kind: "port-in-use", port }`.
 *  It throws any other bind error unchanged. */
export function startAccountHub(options: AccountHubOptions): Hub {
  const origin = accountHubOrigin(options.lane)
  const handler = createAccountHubHandler(options, origin)
  const port = accountHubPort(options.lane)
  try {
    const server = Bun.serve({ hostname: ACCOUNT_HUB_HOSTNAME, port, fetch: handler })
    return {
      origin,
      held: () => true,
      stop: () => { server.stop(true) },
    }
  } catch (error) {
    throw hubBindFailure(error, port) ?? error
  }
}

/** The start failure for a hub bind error that reports a port another
 *  program holds, or none for any other error. A held port is the host's
 *  state and not this build's failure, so the start names it as its refusal,
 *  with the port, and a client shows the remedy that works. */
function hubBindFailure(error: unknown, port: number): ServeStartupFailure | undefined {
  return error instanceof Error && "code" in error && error.code === "EADDRINUSE"
    ? new ServeStartupFailure(error.message, { kind: "port-in-use", port })
    : undefined
}

function accountHeaders(): Headers {
  const headers = applyControlUiSecurityHeaders(new Headers())
  headers.set("Cache-Control", "no-store")
  return headers
}

/** What the list says after a request that it refused or completed. A list
 *  with a notice is where a person just acted, so it starts no project by
 *  itself. */
const NOTICES = {
  stale: "The project list was out of date, so nothing changed. Choose the project again.",
  removed: `Removed the project from this list. ${ADD_PROJECT_COPY.removed}`,
  used: "That project is in use, so it stays on this list. Close it on every surface first.",
  gone: "That project is no longer on this list. Choose a project again.",
  failed: "The project did not start. Its row says why. Choose Retry after you repair the cause.",
} as const
type HubNotice = keyof typeof NOTICES

function hubNotice(url: URL): HubNotice | undefined {
  const notice = url.searchParams.get("notice")
  return notice !== null && isHubNotice(notice) ? notice : undefined
}

function isHubNotice(value: string): value is HubNotice {
  return Object.hasOwn(NOTICES, value)
}

// The link or button covers the row. Remove sits above that hit area as a separate control.
const PAGE_STYLE = `main{width:min(42rem,100%);min-width:0}h1{font-size:1rem}.notice{margin:0 0 .75rem;color:var(--fw-fg-muted)}.notice:empty{margin:0}
ul{list-style:none;margin:0;padding:0;display:grid;gap:.5rem}
li{position:relative;display:flex;align-items:center;gap:.5rem;padding:.5rem .75rem;border:1px solid var(--fw-hairline);border-radius:.5rem;background:var(--fw-raised)}
.identity{flex:1;min-width:0;display:grid;overflow-wrap:anywhere}.path,.state,.empty,.remove{color:var(--fw-fg-muted)}
.action,main button{display:grid;place-items:center;min-height:44px;min-width:44px;border:none;background:transparent;font:inherit;cursor:pointer}
#root{position:fixed;inset:0}#root:empty{display:none}
.picker{color:var(--fw-link);position:sticky;bottom:0;background:var(--fw-bg)}
.action{color:var(--fw-link);text-decoration:none;order:1}.action span{font-size:1.25rem}
.action::after{content:"";position:absolute;inset:0;border-radius:.5rem}
li:has(.action:is(a,:enabled):hover){background:var(--fw-secondary-hover)}
.action:focus-visible{outline:none}.action:focus-visible::after{outline:2px solid var(--fw-focus);outline-offset:2px}
.action:disabled{cursor:default;color:var(--fw-fg-muted)}.remove{position:relative}.remove:hover{color:var(--fw-error)}`

/** What the page shows, or the open project's link that it goes to instead. */
type HubView =
  | { readonly link: string }
  | {
    readonly title: string
    /** Markup inside `<main>`. */
    readonly body: string
    /** What the page asks for a second later, while a state resolves itself. */
    readonly next?: string
  }

function projectPath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`
}

function projectList(projects: readonly AccountHubProject[], notice: HubNotice | undefined, canAdd: boolean): HubView {
  const listed = projects.map(({ label, projectRoot }) => ({ label, root: projectRoot }))
  const rows = projects.map((project) => {
    const path = distinguishingPath({ label: project.label, root: project.projectRoot }, listed)
    const detail = path === undefined ? "" : `<span class="path" title="${escapeHtml(project.projectRoot)}">${escapeHtml(path)}</span>`
    // Each control names its project, with the path that tells two projects
    // of one name apart, so a screen reader never reads two identical rows.
    const name = escapeHtml(path === undefined ? project.label : `${project.label} (${project.projectRoot})`)
    const failed = project.state === "failed" || project.state === "unavailable"
    const failure = failed ? `<span role="alert">${escapeHtml(project.error ?? "Project failed to open")}</span>` : ""
    const state = project.state === "asleep" || isChanging(project) ? `<span class="state">${project.released && project.state === "asleep" ? "released" : project.state}</span>` : ""
    const disabled = isChanging(project) ? " disabled aria-disabled=\"true\"" : ""
    const verb = failed ? "Retry" : "Open"
    const arrow = '<span aria-hidden="true">→</span>'
    const action = project.state === "open" && project.link
      ? `<a class="action" href="${escapeHtml(project.link)}" aria-label="Open ${name}">${arrow}</a>`
      : `<button type="button" class="action" value="${projectPath(project.id)}/open" aria-label="${verb} ${name}"${disabled}>${failed ? verb : arrow}</button>`
    // Only a project no surface is using leaves the list from here; an open
    // or starting one is somebody's, and closing it is not this page's call.
    const remove = removable(project)
      ? `<button type="button" class="remove" value="${projectPath(project.id)}/forget" aria-label="Remove ${name} from this list">Remove</button>`
      : ""
    return `<li id="${escapeHtml(project.id)}"><div class="identity"><strong>${escapeHtml(project.label)}</strong>${detail}${state}${failure}</div>${action}${remove}</li>`
  }).join("")
  // The notice keeps its place when it is empty, so a screen reader hears the
  // text that a request puts in it.
  const lead = `<p class="notice" role="status">${notice === undefined ? "" : NOTICES[notice]}</p>`
  const list = rows ? `<ul>${rows}</ul>` : ""
  const add = canAdd ? `<button type="button" class="picker" value="/picker">${ADD_PROJECT_COPY.action}</button>` : ""
  const hint = canAdd ? ADD_PROJECT_COPY.meaning : "Open Flywheel in a project's terminal to add it."
  return {
    title: "Flywheel",
    body: `<h1>Flywheel projects</h1>${lead}${list}${projects.length <= 1 ? `<p class="empty">${hint}</p>` : ""}${add}`,
    ...projects.some(isChanging) ? { next: notice === undefined ? "/projects" : `/projects?notice=${notice}` } : {},
  }
}

function removable(project: AccountHubProject): boolean {
  return project.state === "asleep" || project.state === "failed"
}

function isChanging(project: AccountHubProject): boolean {
  return project.state === "starting" || project.state === "closing"
}

function renderStarting(project: AccountHubProject): HubView {
  const label = escapeHtml(project.label)
  const closing = project.state === "closing"
  return {
    title: `${project.label} | Flywheel`,
    body: renderLoadingCard(closing ? "Closing Flywheel" : "Starting Flywheel", `${closing ? "Closing" : "Opening"} ${label}.`),
    next: projectPath(project.id),
  }
}

/** The page of the hub, the same for every request: it names no project. Its
 *  script asks for the projects with the browser's key, or shows how to get
 *  one (PI-LOCAL-005). */
const PAGE = renderFlywheelPage({
  title: "Flywheel",
  style: PAGE_STYLE,
  script: "/hub.js",
  body: `<template id="usage">${renderMessageCard("Run <code>flywheel web</code> in a terminal on this machine. It opens this page with your projects.")}</template>`
    + `<template id="away">${renderMessageCard(`<span role="status">Flywheel does not answer. This page continues when it does. To start it, run <code>flywheel web</code> in a terminal on this machine.</span>`)}</template>`,
})

/** Creates the request boundary for the hub served at `origin`
 * (ARCH-PROTOCOL-007, ARCH-PROTOCOL-083). A read answers with files that name
 * no project. Every other request is a POST that carries the browser's key,
 * the hub's exact host, and its exact origin, which a browser states in a POST
 * and leaves out of a same-origin read. It answers with the view the page
 * shows next. `/key` alone carries a code of the web command instead, and
 * answers with the key. A request that is not admitted gets the page itself,
 * so a tab that shows a page of an older service still learns what to do. */
export function createAccountHubHandler(options: AccountHubOptions, origin: string): (request: Request) => Promise<Response> {
  const starts = new Set<string>()
  const renderList = (listed: readonly AccountHubProject[], notice: HubNotice | undefined) =>
    projectList(listed, notice, options.projectOffers !== undefined)
  let bundle: string | undefined
  // The same tile the web client serves as its icon, so a bookmark of the
  // project list carries the drawing the project pages carry.
  const files = new Map([
    ["/", { type: "text/html; charset=utf-8", body: PAGE }],
    ["/hub.js", { type: "text/javascript; charset=utf-8", body: pageScript }],
    ["/icon.svg", { type: "image/svg+xml", body: brandTileSvg(512, { corners: "rounded" }) }],
  ])
  const projects = async (): Promise<AccountHubProject[]> => (await options.listProjects()).map((project) => {
    if (!starts.has(project.id) || project.state === "open" || isChanging(project)) return project
    return { ...project, state: "starting" }
  })
  const start = (id: string, explicitOpen: boolean): void => {
    if (starts.has(id)) return
    starts.add(id)
    void options.openProject(id, explicitOpen).catch(() => {}).finally(() => {
      starts.delete(id)
    })
  }
  /** One project on its way to open. An asleep one starts, also when the
   *  service that began its start was replaced. */
  const follow = async (id: string): Promise<HubView> => {
    const listed = await projects()
    const project = listed.find((candidate) => candidate.id === id)
    if (!project) return renderList(listed, "gone")
    if (project.state === "open" && project.link) return { link: options.handoff?.(id, project.link) ?? project.link }
    if (project.state === "failed" || project.state === "unavailable") return renderList(listed, "failed")
    if (project.state === "asleep" && project.released) return renderList(listed, undefined)
    if (project.state === "asleep") start(id, false)
    return renderStarting(project)
  }
  const open = (id: string, explicitOpen: boolean): Promise<HubView> => {
    start(id, explicitOpen)
    return follow(id)
  }
  const forget = async (id: string): Promise<HubView> => {
    const listed = await projects()
    const project = listed.find((candidate) => candidate.id === id)
    if (!project) return renderList(listed, "gone")
    const outcome = removable(project) ? await options.forgetProject(id) : "in-use"
    return renderList(await projects(), outcome === "removed" ? "removed" : outcome === "in-use" ? "used" : "gone")
  }
  /** The list. Without a notice it is the address itself, which opens or
   *  starts the only known project, and retries it when it failed to start
   *  (PI-LOCAL-005, PI-LOCAL-007). */
  const list = async (notice: HubNotice | undefined): Promise<HubView> => {
    const listed = await projects()
    const only = notice === undefined && listed.length === 1 ? listed[0] : undefined
    if (only?.released) return renderList(listed, notice)
    if (only?.state === "asleep" || only?.state === "failed") return open(only.id, false)
    if (only?.state === "open" || only?.state === "starting") return follow(only.id)
    return renderList(listed, notice)
  }
  return async (request) => {
    const url = new URL(request.url, origin)
    const headers = accountHeaders()
    if (bundle && (url.pathname === `${bundle}.js` || url.pathname === `${bundle}.css`) &&
      options.assets && isReadHttpMethod(request.method) && isServedHost(request.headers, origin)) {
      return serveControlUiStatic(request, options.assets.prepare())
    }
    const file = files.get(url.pathname)
    const route = /^\/(?:key|picker|offers|projects(?:\/([^/]+)(?:\/(open|forget|new))?)?)$/.exec(url.pathname)
    if (!file && !route) return new Response("Not Found", { status: 404, headers })
    if (file ? !isReadHttpMethod(request.method) : request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers })
    if (file) {
      // A HEAD answers with the whole body too: the server sends its headers
      // alone, with the length its GET body has.
      headers.set("Content-Type", file.type)
      return new Response(file.body, { headers })
    }
    const refuse = (): Response => {
      headers.set("Content-Type", "text/html; charset=utf-8")
      return new Response(PAGE, { status: 403, headers })
    }
    if (!isServedHost(request.headers, origin) || !isServedOrigin(request.headers.get("Origin"), origin)) return refuse()
    const presented = bearerToken(request.headers)
    if (url.pathname === "/key") {
      const key = await options.key.redeem(presented)
      return key === undefined ? refuse() : new Response(key, { headers })
    }
    if (!await options.key.admits(presented)) return refuse()
    if (url.pathname === "/offers") return browserOffers(request, origin, headers, options.projectOffers)
    if (url.pathname === "/picker") {
      if (!options.assets || !options.projectOffers) return refuse()
      await options.assets.openable().catch(() => {})
      const state = options.assets.prepare()
      if (state.kind !== "resolved") {
        const body = `<p role="alert">${ADD_PROJECT_COPY.unreadable}</p><button class="picker" value="/picker">${ADD_PROJECT_COPY.retry}</button>`
        return Response.json({ title: ADD_PROJECT_COPY.action, body }, { headers })
      }
      bundle = `/client/${state.identity}/local/webview`
      return Response.json({ picker: bundle }, { headers })
    }
    const id = route?.[1] === undefined ? undefined : decodeURIComponent(route[1])
    if (id !== undefined && route?.[2] === "new") {
      const link = await options.openProject(id, true).catch(() => undefined)
      if (!link || !options.handoff) return new Response(null, { status: 409, headers })
      return Response.json({ link: options.handoff(id, link, { kind: "new" }) }, { headers })
    }
    const view = id === undefined ? list(hubNotice(url)) : route?.[2] === "open" ? open(id, true) : route?.[2] === "forget" ? forget(id) : follow(id)
    return Response.json(await view, { headers })
  }
}
