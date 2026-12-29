import { Redacted, type Schema } from "effect"
import { join } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { ProjectOfferRequest } from "../../../../protocol/runtime/project-offers.js"
import type { ProjectOffers } from "../../../../protocol/client/projects/add-project.js"
import type { FolderOfClient } from "./project-of-client.js"
import { startRefusalOf } from "../../../../protocol/runtime/serve-handshake.js"
import { startupPhase, type StartupReached } from "../../../../protocol/runtime/startup-steps.js"
import {
  ACCOUNT_ATTACH_LATER_MAX_BYTES,
  createAccountAttachReader,
  encodeAccountAttachResponse,
  type AccountModuleRequest,
  type ForgetProjectOutcome,
} from "../../../../protocol/runtime/account-attach.js"
import type { AccountProjectAnswer, AccountProjectRequest } from "../../../../protocol/runtime/project-acts.js"
import { RUNTIME_LIVENESS_POLICY } from "../../../../protocol/runtime-liveness.js"
import type { SettledControlUiAssetState } from "../web-serving/control-ui-assets.js"

export interface AccountProjectConnection {
  readonly receive: (bytes: Uint8Array) => void | Promise<void>
  readonly release: () => void
}

export interface AccountSocketRouter<Connection extends object | string | number> {
  readonly receive: (connection: Connection, bytes: Uint8Array) => Promise<"accepted" | "pending" | "rejected">
  readonly close: (connection: Connection) => void
}

interface ConnectionAdmission {
  readonly reader: ReturnType<typeof createAccountAttachReader>
  closed: boolean
  intent?: "runtime" | "browser" | "look"
  later: Uint8Array[]
  laterBytes: number
  routing: boolean
  binding?: AccountProjectConnection
  opening?: Promise<AccountProjectConnection>
  /** Aborts when the connection of an attach that opens no project closes before its request ends. */
  withdrawn?: AbortController
}

async function serveOffers(offers: ProjectOffers, request: ProjectOfferRequest, answer: (payload: Schema.Json) => Promise<void>, closed: AbortSignal): Promise<void> {
  if (request.kind === "read") {
    for (const offer of await offers.read()) {
      if (closed.aborted) break
      await answer(offer)
    }
  } else if (request.kind === "folders") {
    if (!offers.folders) throw new Error("This client cannot choose a path.")
    await answer(await offers.folders(request.path))
  } else await answer(await offers.add(request))
}

/** Admit account-socket connections and route their remaining protocol bytes
 * to the canonical project's shared handler. Project opening settles before
 * bytes after AccountAttach are delivered. Each socket owns an independent
 * project binding and releases its own client hold when it closes.
 *
 * A `look` attach carries the protocol like a `runtime` attach, to read a
 * project that is open already. The owner of the projects refuses one that is
 * not, and gives it no hold.
 *
 * A `client` attach only asks where this runtime's client bundle for one host
 * is and ends with the answer: that host's directory under the client root,
 * and the identity of the whole client. Whether the page a host mounts is this
 * runtime's is checked where every host attaches, at the protocol's event
 * attach, not here.
 *
 * A `confirm-ended` attach takes the person's word about a project's holder on
 * another system. It opens no project: its client attaches again.
 *
 * A `module` attach sends one request to a module's account-lifetime service
 * and opens no project. Its answers stream on the connection until the
 * service ends the request, and a close before then withdraws it.
 *
 * A `feed` attach streams the account feed until the connection closes, and a
 * `projects` attach the rows of the Projects view. A `forget` attach removes
 * one known project, and a `project` attach does one act on a project. Both
 * end with the answer. None of them opens a project for its connection. */
export function createAccountSocketRouter<Connection extends object | string | number>(options: {
  readonly credential: Redacted.Redacted<string>
  readonly canonicalizeProjectRoot: (projectRoot: string) => string
  readonly send?: (connection: Connection, bytes: Uint8Array) => void | Promise<void>
  /** Told once for each connection whose attach is accepted, before any work
   *  on its request starts. What the service does next, such as building the
   *  web client or opening a project, can take longer than an unheld service
   *  stays up, so the connection must hold the service from here until it
   *  closes. */
  readonly admitted?: (connection: Connection) => void
  /** Answers a client's cutover request: `retiring` once the service has
   *  begun to make way for another, which `beforeRetire` tells the client
   *  before the listener withdraws, and `busy` while it stays. */
  readonly answerCutover: (beforeRetire?: () => Promise<void>) => Promise<"busy" | "retiring">
  /** Answers a person's restart request in the same words as a cutover: the
   *  service makes way for a successor whatever build it runs. */
  readonly answerRestart: (beforeRetire?: () => Promise<void>) => Promise<"busy" | "retiring">
  /** Serves a `module` attach: hands `request` to the account-lifetime
   *  service of `module`, which sends each answer through `answer` and
   *  settles when the request ends. `withdrawn` aborts when the client
   *  closes first. A rejection is the failure the client reads. */
  readonly moduleRequest: (module: string, request: AccountModuleRequest, answer: (payload: Schema.Json) => Promise<void>, withdrawn: AbortSignal) => Promise<void>
  /** Serves the account feed on one connection: hands encoded lines to
   *  `write`, whose promise settles once the socket took them, and settles
   *  after `closed` aborts. */
  readonly feed: (write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal) => Promise<void>
  readonly projectOffers: (caller: string) => ProjectOffers
  /** Serves the rows of the Projects view on one connection, as `feed` serves its lines. */
  readonly projectRows: (write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal) => Promise<void>
  /** Does one act on a project and answers what became of it. `closed` aborts when the client closes first. */
  readonly projectAct: (request: AccountProjectRequest, closed: AbortSignal) => Promise<AccountProjectAnswer>
  /** Removes the known project of id `project`. */
  readonly forgetProject: (project: string) => ForgetProjectOutcome
  /** The client root and identity this runtime serves, or why it serves none. */
  readonly client: () => Promise<SettledControlUiAssetState>
  /** The link that answers a `browser` attach once its project serves its page. */
  readonly browserLink: () => Promise<string>
  /** Serves a `confirm-ended` attach: settles once no owner on another system
   *  that came until `since` is recorded. A rejection is the failure the client
   *  reads. */
  readonly confirmEnded: (canonicalProjectRoot: string, since: number) => Promise<void>
  /** How often an attach whose project is still opening repeats the step the
   *  open has reached. A step can run for minutes without another report, and
   *  a client takes a longer quiet for a dead service. */
  readonly heartbeatIntervalMs?: number
  /** Opens the project of the folder, or for a `look` finds it open already.
   *  `project` is the id of the project that the client expects there. */
  readonly openProject: (folder: FolderOfClient, intent: "runtime" | "browser" | "look", connection: Connection, onStartupStep?: (reached: StartupReached) => void) => Promise<AccountProjectConnection>
}): AccountSocketRouter<Connection> {
  const connections = new Map<Connection, ConnectionAdmission>()
  const encoder = new TextEncoder()
  const send = (connection: Connection, response: Parameters<typeof encodeAccountAttachResponse>[0]): Promise<void> =>
    Promise.resolve(options.send?.(connection, encoder.encode(encodeAccountAttachResponse(response))))
  const release = (admission: ConnectionAdmission): void => {
    const binding = admission.binding
    admission.binding = undefined
    binding?.release()
  }
  return {
    async receive(connection, bytes) {
      const current = connections.get(connection)
      if (current?.closed) return "rejected"
      if (current?.binding && current.routing) {
        if (current.intent !== "browser") await current.binding.receive(bytes)
        return "accepted"
      }
      if (current?.intent !== undefined) {
        if (current.intent !== "browser") {
          current.laterBytes += bytes.length
          if (current.laterBytes > ACCOUNT_ATTACH_LATER_MAX_BYTES) {
            current.closed = true
            release(current)
            if (!current.opening) connections.delete(connection)
            return "rejected"
          }
          current.later.push(bytes.slice())
        }
        return "pending"
      }
      const pending = current ?? {
        reader: createAccountAttachReader({
          credential: options.credential,
          canonicalizeProjectRoot: options.canonicalizeProjectRoot,
        }),
        closed: false,
        later: [],
        laterBytes: 0,
        routing: false,
      }
      connections.set(connection, pending)
      const result = pending.reader.push(bytes)
      if (result.kind !== "accepted") {
        if (result.kind === "rejected") connections.delete(connection)
        return result.kind
      }
      options.admitted?.(connection)

      if (result.intent === "cutover" || result.intent === "restart") {
        if (result.remainder.length > 0) {
          connections.delete(connection)
          return "rejected"
        }
        const answer = result.intent === "cutover" ? options.answerCutover : options.answerRestart
        const outcome = await answer(() => send(connection, { kind: "retiring" }))
        if (outcome === "busy") await send(connection, { kind: "busy" })
        connections.delete(connection)
        return "accepted"
      }
      if (result.intent === "client") {
        if (result.remainder.length > 0) {
          connections.delete(connection)
          return "rejected"
        }
        const client = await options.client()
        await send(connection, client.kind === "resolved"
          ? { kind: "client", bundle: { dir: join(client.root, result.host), identity: client.identity } }
          : { kind: "failed", error: client.error })
        connections.delete(connection)
        return "accepted"
      }
      if (result.intent === "confirm-ended") {
        if (result.remainder.length > 0) {
          connections.delete(connection)
          return "rejected"
        }
        try {
          await options.confirmEnded(result.projectRoot, result.since)
          await send(connection, { kind: "confirmed" })
        } catch (cause) {
          await send(connection, { kind: "failed", error: errorMessage(cause) })
        }
        connections.delete(connection)
        return "accepted"
      }
      if (result.intent === "module" || result.intent === "offers") {
        if (result.remainder.length > 0) {
          connections.delete(connection)
          return "rejected"
        }
        const withdrawn = new AbortController()
        pending.withdrawn = withdrawn
        try {
          const answer = (payload: Schema.Json) => withdrawn.signal.aborted ? Promise.resolve() : send(connection, { kind: "answer", payload })
          if (result.intent === "module") await options.moduleRequest(result.module, result.request, answer, withdrawn.signal)
          else await serveOffers(options.projectOffers(result.caller), result.request, answer, withdrawn.signal)
          if (!withdrawn.signal.aborted) await send(connection, { kind: "end" })
        } catch (cause) {
          if (!withdrawn.signal.aborted) await send(connection, { kind: "failed", error: errorMessage(cause) })
        }
        connections.delete(connection)
        return "accepted"
      }
      if (result.intent === "feed" || result.intent === "forget" || result.intent === "projects" || result.intent === "project") {
        if (result.remainder.length > 0) {
          connections.delete(connection)
          return "rejected"
        }
        const withdrawn = new AbortController()
        pending.withdrawn = withdrawn
        try {
          const write = (lines: Uint8Array): Promise<void> => Promise.resolve(options.send?.(connection, lines))
          if (result.intent === "feed") await options.feed(write, withdrawn.signal)
          else if (result.intent === "projects") await options.projectRows(write, withdrawn.signal)
          else if (result.intent === "forget") await send(connection, { kind: "forgot", outcome: options.forgetProject(result.project) })
          else {
            const answer = await options.projectAct(result.request, withdrawn.signal)
            if (!withdrawn.signal.aborted) await send(connection, { kind: "project", answer })
          }
        } catch (cause) {
          if (!withdrawn.signal.aborted) await send(connection, { kind: "failed", error: errorMessage(cause) })
        }
        connections.delete(connection)
        return "accepted"
      }
      pending.intent = result.intent
      pending.laterBytes = result.remainder.length
      if (result.intent !== "browser" && pending.laterBytes > ACCOUNT_ATTACH_LATER_MAX_BYTES) {
        pending.closed = true
        connections.delete(connection)
        return "rejected"
      }
      await send(connection, { kind: "starting" })
      if (pending.closed) {
        connections.delete(connection)
        return "rejected"
      }
      let phaseWrites = Promise.resolve()
      let latest: StartupReached | undefined
      const reportStep = (): void => {
        const reached = latest
        if (reached === undefined) return
        // The socket is where a step leaves this build, so this is the one
        // place a step becomes the label and count a client of any build reads.
        phaseWrites = phaseWrites.then(() => {
          if (!pending.closed) return send(connection, { kind: "phase", ...startupPhase(reached) })
        })
        // The receive task observes this failure after opening settles.
        void phaseWrites.catch(() => {})
      }
      const heartbeat = setInterval(reportStep, options.heartbeatIntervalMs ?? RUNTIME_LIVENESS_POLICY.heartbeatIntervalMs)
      const opening = options.openProject(result, result.intent, connection, (reached) => {
        latest = reached
        reportStep()
      }).finally(() => { clearInterval(heartbeat) })
      pending.opening = opening
      try {
        const binding = await opening
        pending.opening = undefined
        pending.binding = binding
        await phaseWrites
        if (pending.closed) {
          release(pending)
          connections.delete(connection)
          return "rejected"
        }
        await send(connection, result.intent === "browser" ? { kind: "browser", link: await options.browserLink() } : { kind: "ready" })
        if (pending.closed) {
          connections.delete(connection)
          return "rejected"
        }
        pending.routing = true
        if (result.intent !== "browser") {
          if (result.remainder.length > 0) await binding.receive(result.remainder)
          for (const later of pending.later) await binding.receive(later)
          pending.later = []
          pending.laterBytes = 0
        }
        return "accepted"
      } catch (cause) {
        pending.opening = undefined
        await phaseWrites.catch(() => {})
        if (!pending.closed) {
          const refusal = startRefusalOf(cause)
          await send(connection, { kind: "failed", error: errorMessage(cause), ...(refusal === undefined ? {} : { refusal }) })
        }
        release(pending)
        connections.delete(connection)
        return "rejected"
      }
    },
    close(connection) {
      const current = connections.get(connection)
      if (!current) return
      current.closed = true
      current.withdrawn?.abort()
      release(current)
      if (!current.opening && !current.withdrawn) connections.delete(connection)
    },
  }
}
