import { Schema } from "effect"

import { WebProjectOfferSchema, AddProjectResultSchema, type ProjectOfferRequest } from "../../src/protocol/runtime/project-offers.js"
import type { ProjectOffers } from "../../src/protocol/client/projects/add-project.js"
import { AccountTargetSchema } from "../../src/protocol/client/projects/account-target.js"
import { accountPinsKey, mergeAccountPins } from "../src/client/session/account/account-pins.js"
import type { AccountHostCapability, AccountTarget } from "../src/host.js"
import { pathForSession } from "./route.js"

const decodeOffers = Schema.decodeUnknownSync(Schema.Array(WebProjectOfferSchema))
const decodeAdded = Schema.decodeUnknownSync(AddProjectResultSchema)

/** The hub and an admitted project tab use the same names-only requests. */
export function localOffers(post: (body: Exclude<ProjectOfferRequest, { kind: "folders" }>, client: string) => Promise<Response>): ProjectOffers {
  const client = crypto.randomUUID()
  return {
    read: async () => decodeOffers(await (await post({ kind: "read" }, client)).json()),
    add: async choice => decodeAdded(await (await post(choice, client)).json()),
  }
}

const decodeAdmission = Schema.decodeUnknownSync(Schema.Struct({
  projectId: Schema.NonEmptyString,
  machineName: Schema.String,
  machineId: Schema.NonEmptyString,
  grant: Schema.NonEmptyString,
  target: Schema.optionalKey(AccountTargetSchema),
  pins: Schema.optionalKey(Schema.String),
}))
const decodeLink = Schema.decodeUnknownSync(Schema.Struct({ link: Schema.String }))

/** A handoff must point to a loopback project, never an external page. */
export async function projectAddress(response: Response): Promise<URL> {
  const url = new URL(decodeLink(await response.json()).link)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Invalid project address.")
  return url
}

const decodeOutcome = Schema.decodeUnknownSync(Schema.Literals(["removed", "unknown", "in-use"]))
const decodePending = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  entry: Schema.NonEmptyString,
  target: AccountTargetSchema,
})))

// Only the destination history entry may resume the action. Keep the action
// in tab storage so delivery also clears it for any copied history entries.
function pendingTarget(page: Window, key: string, incoming: AccountTarget | undefined, fresh: boolean) {
  const handled = () => {
    try { page.sessionStorage.removeItem(key) } catch { /* Storage is optional. */ }
  }
  let target = incoming
  try {
    const state: unknown = page.history.state
    if (fresh) {
      handled()
      // A plain session already has its own reloadable path.
      if (incoming && (incoming.kind !== "session" || incoming.action)) {
        const entry = crypto.randomUUID()
        page.history.replaceState({ ...(state instanceof Object ? state : {}), flywheelHandoff: entry }, "")
        page.sessionStorage.setItem(key, JSON.stringify({ entry, target: incoming }))
      }
    } else if (state instanceof Object && "flywheelHandoff" in state) {
      const saved = page.sessionStorage.getItem(key)
      if (saved) {
        const pending = decodePending(saved)
        if (pending.entry === state.flywheelHandoff) target = pending.target
      }
    }
  } catch {
    // Even without storage the current mount can deliver the handoff.
  }
  return { target, handled }
}

/** Redeems a hub or switch ticket once. Reloads present only the stored
 *  grant. A project link on its own supplies neither. Failure to admit the
 *  account never prevents the project client from connecting. */
export async function localAccount(
  page: Window,
  lane: string,
  token: string,
  ticket: string | undefined,
  lifetime: AbortSignal,
): Promise<{ account: AccountHostCapability; target?: AccountTarget; handled(): void; revoke(): void } | undefined> {
  const key = `flywheel.local.account.v1:${lane}`
  const read = (name: string) => {
    try { return page.localStorage.getItem(name) } catch { return null }
  }
  const credential = ticket ?? read(key)
  if (!credential) return undefined
  const revoked = new AbortController()
  const active = AbortSignal.any([lifetime, revoked.signal])
  const post = async (operation: string, presented: string, body?: unknown, signal = active, client?: string) => {
    const send = () => page.fetch(`/account/${lane}/${operation}`, {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${token}`, "X-Flywheel-Account": presented, ...(client ? { "X-Flywheel-Client": client } : {}) },
      body: JSON.stringify(body),
    })
    let response = await send()
    // The starting listener answers before the project can redeem a ticket.
    // Retry only admission, never a project operation.
    for (let retry = 0; retry < 3; retry++) {
      if (operation !== "enter" || response.status !== 503) break
      await new Promise<void>(resolve => { page.setTimeout(resolve, 1_000) })
      signal.throwIfAborted()
      response = await send()
    }
    if (response.status === 403 || (operation === "feed" && response.status === 409)) revoked.abort()
    if (!response.ok) throw new Error(operation === "open" ? "Could not open this project." : "Could not reach the project list.")
    return response
  }

  const entering = AbortSignal.any([active, AbortSignal.timeout(5_000)])
  const admission = await post("enter", credential, undefined, entering).then(response => response.json()).then(decodeAdmission).catch(() => undefined)
  if (!admission || lifetime.aborted) return undefined
  const { projectId, machineName, machineId, grant, target, pins } = admission
  const pinsKey = accountPinsKey(machineId)
  try {
    page.localStorage.setItem(key, grant)
    if (pins !== undefined) page.localStorage.setItem(pinsKey, mergeAccountPins(read(pinsKey), pins))
  } catch {
    // Storage can be disabled. This page keeps its grant in memory.
  }
  const account: AccountHostCapability = {
    machineId, machineName, projectId,
    projectOffers: localOffers((body, client) => post("offers", grant, body, active, client)),
    onRevoked(listener) {
      revoked.signal.addEventListener("abort", listener)
      return () => revoked.signal.removeEventListener("abort", listener)
    },
    async connect(onData, signal) {
      const closed = AbortSignal.any([signal, active])
      const response = await post("feed", grant, undefined, closed)
      await response.body?.pipeTo(new WritableStream({ write: onData }), { signal: closed })
    },
    async open(id, selection, leave = async commit => { commit() }) {
      const response = await post("open", grant, { projectId: id, target: selection, pins: read(pinsKey) ?? "[]" })
      const url = await projectAddress(response)
      if (selection.kind === "session" && !selection.action) url.pathname = pathForSession(selection.sessionId)
      await leave(() => page.location.assign(url.href))
    },
    // The page's policy lets it reach its own origin only, and each project has another. Its opener is the entry below.
    goBack: () => page.history.back(),
    async forget(id) {
      return decodeOutcome(await (await post("forget", grant, { projectId: id })).json())
    },
    async setProjectColor(id, slot) {
      await post("color", grant, { projectId: id, slot })
    },
  }
  const pending = pendingTarget(page, `${key}:pending:${projectId}`, target, ticket !== undefined)
  return { account, ...pending, revoke: () => revoked.abort() }
}
