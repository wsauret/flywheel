import { randomBytes } from "node:crypto"
import { hostname } from "node:os"
import { Option, Schema } from "effect"

import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { isProjectColorSlot } from "../../../../infra/projects/project-color.js"
import type { ProjectStates } from "../known/project-states.js"
import { AccountTargetSchema, type AccountTarget } from "../../../../protocol/client/projects/account-target.js"
import type { AccountFeed } from "../connections/account-feed.js"
import type { AccountHubOptions } from "./hub.js"
import type { HubKey } from "./hub-key.js"
import { applyControlUiSecurityHeaders } from "./control-ui-csp.js"
import { authorizeToken } from "./token-auth.js"

const decodeOpen = Schema.decodeUnknownOption(Schema.Struct({
  projectId: Schema.NonEmptyString,
  target: AccountTargetSchema,
  pins: Schema.optionalKey(Schema.String),
}))
const decodeForget = Schema.decodeUnknownOption(Schema.Struct({ projectId: Schema.NonEmptyString }))
const decodeColor = Schema.decodeUnknownOption(Schema.Struct({ projectId: Schema.NonEmptyString, slot: Schema.Number.check(Schema.makeFilter(isProjectColorSlot)) }))

interface Handoff {
  readonly projectId: string
  readonly origin: string
  readonly target?: AccountTarget
  readonly pins?: string
}

/** A hub navigation carries a single-use ticket, not the hub key. Only
 *  the destination origin can redeem it, after project token admission.
 *  Actions and browser pins never enter the URL or a reload. */
export function createBrowserSessions(
  lane: ServeLane,
  key: HubKey,
  openProject: AccountHubOptions["openProject"],
  forgetProject: AccountHubOptions["forgetProject"],
  serve: AccountFeed["serveWeb"],
  setProjectColor: ProjectStates["setProjectColor"],
) {
  const pending = new Map<string, Handoff>()
  function handoff(projectId: string, link: string, target?: AccountTarget, pins?: string): string {
    const origin = new URL(link).origin
    const code = randomBytes(24).toString("hex")
    pending.set(code, { projectId, origin, target, pins })
    setTimeout(() => pending.delete(code), 60_000).unref()
    return `${link}&account=${code}`
  }

  async function accountResponse(projectId: string, request: Request, origin: string): Promise<Response> {
    const headers = applyControlUiSecurityHeaders(new Headers({ "Cache-Control": "no-store" }))
    const refuse = (status: number) => new Response(null, { status, headers })
    const credential = request.headers.get("X-Flywheel-Account")
    if (!credential) return refuse(403)
    const operation = new URL(request.url).pathname.slice(`/account/${lane}/`.length)
    const grant = await key.projectGrant(projectId, origin)
    const ticket = operation === "enter" ? pending.get(credential) : undefined
    if (ticket?.origin === origin && ticket.projectId === projectId) pending.delete(credential)
    else if (!authorizeToken(credential, grant)) return refuse(403)

    if (operation === "enter") {
      const name = hostname().replace(/\.local$/, "")
      return Response.json({
        projectId, grant, machineId: `local:${lane}`, machineName: lane === "dev" ? `dev (${name})` : name,
        target: ticket?.target, pins: ticket?.pins,
      }, { headers })
    }
    if (operation === "feed") {
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      const writer = stream.writable.getWriter()
      void serve(lines => writer.write(lines), request.signal)
        .then(() => writer.close(), () => writer.abort()).catch(() => {})
      headers.set("Content-Type", "application/x-ndjson")
      return new Response(stream.readable, { headers })
    }

    const input: unknown = await request.json().catch(() => undefined)
    if (operation === "color") {
      const decoded = decodeColor(input)
      if (Option.isNone(decoded)) return refuse(400)
      try {
        setProjectColor(decoded.value.projectId, decoded.value.slot)
        return new Response(null, { status: 204, headers })
      } catch {
        return refuse(409)
      }
    }
    if (operation === "forget") {
      const decoded = decodeForget(input)
      return Option.isNone(decoded) ? refuse(400) : Response.json(await forgetProject(decoded.value.projectId), { headers })
    }
    const decoded = decodeOpen(input)
    if (operation !== "open" || Option.isNone(decoded)) return refuse(400)
    const { projectId: destination, target, pins } = decoded.value
    const link = await openProject(destination, true).catch(() => undefined)
    if (!link) return refuse(409)
    return Response.json({ link: handoff(destination, link, target, pins) }, { headers })
  }

  return { handoff, accountResponse }
}