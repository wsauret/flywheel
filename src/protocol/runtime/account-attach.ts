import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Redacted } from "effect"
import { decodeProjectOfferRequest, type ProjectOfferRequest } from "./project-offers.js"
import type { RuntimeStartupPhase } from "./app-service-types.js"
import { type AccountProjectAnswer, type AccountProjectRequest, decodeAccountProjectAnswer, decodeAccountProjectRequest } from "./project-acts.js"
import { decodeServeStartRefusal, decodeServeStatusLine, encodeServeStatusRecord, type ServeStartRefusal } from "./serve-handshake.js"

const ACCOUNT_ATTACH_MAX_BYTES = 4_096
/** One answer to a `module` attach. It can hold text that a person reads, such as the end of a log. */
const ACCOUNT_MODULE_ANSWER_MAX_BYTES = 1024 * 1024
/** Maximum retained input while an account socket waits for project admission. */
export const ACCOUNT_ATTACH_LATER_MAX_BYTES = 64 * 1024
const LINE_FEED = 10
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })

import { CLIENT_IDENTITY_PATTERN } from "./client-identity.js"

/** The hosts that ask the account socket where their client bundle is. The
 *  editor loads it from the directory the runtime names; the phone never asks,
 *  because its bundle reaches it through the relay under the same identity. */
type ClientHost = "editor"

/** Where one host's client bundle is and which client identity it belongs
 *  to. `dir` holds that host's `webview.js` and `webview.css`; `identity` is
 *  the one identity of the whole client the runtime serves, which the page
 *  states and the runtime checks at every protocol attach. */
export interface ClientBundle {
  readonly dir: string
  readonly identity: string
}

/** One authorization to reopen a released project. Spend it before sending
 *  the attach, so a lost answer cannot replay it on a later connection. */
export function projectOpenIntent(initial = false) {
  let explicitOpen = initial
  return {
    request() { explicitOpen = true },
    take(): boolean {
      const requested = explicitOpen
      explicitOpen = false
      return requested
    },
  }
}

export type AccountAttach =
  /** Opens the project, for `runtime` to attach its protocol on the
   *  connection, and for `browser` to get a link for the person's browser.
   *  `project` is the id of the project that the client has open. When the
   *  folder is not that project any more, the service refuses with
   *  `project-moved`, `project-replaced`, or `project-ended`. Only the first
   *  attach for a person's Open sets `explicitOpen`, never a redial. */
  | { readonly intent: "runtime" | "browser"; readonly explicitOpen?: boolean; readonly projectRoot: string; readonly project?: string; readonly credential: string }
  /** Attaches the protocol to a project that is open now, only to read it, as
   *  the preview of a session list does. It opens no project, holds none open,
   *  and counts as no use of one. A project that is not open refuses it, and
   *  so does a folder that is not `project` any more, as above. */
  | { readonly intent: "look"; readonly projectRoot: string; readonly project?: string; readonly credential: string }
  /** States the person's word that the Flywheel on another system that had
   *  the project open has ended, after an open was refused with
   *  `open-on-another-system`. `since` is the time that the refusal named, so
   *  the word covers no owner that came later. The request itself opens
   *  nothing: the client attaches again after the answer. */
  | { readonly intent: "confirm-ended"; readonly projectRoot: string; readonly since: number; readonly credential: string }
  /** Asks the service to make way for a successor: `cutover` when the
   *  service may be superseded by the current build or source, `restart`
   *  when a person restarts Flywheel in place (PI-INTERACTION-048). */
  | { readonly intent: "cutover"; readonly credential: string }
  | { readonly intent: "restart"; readonly credential: string }
  /** Asks where this runtime's client bundle for `host` is, without opening a project. */
  | { readonly intent: "client"; readonly host: ClientHost; readonly credential: string }
  /** Sends `request` to the account-lifetime service of `module`, without
   *  opening a project. The service answers on the connection until it ends
   *  the request, and closing the connection withdraws the request. */
  | { readonly intent: "module"; readonly module: string; readonly request: AccountModuleRequest; readonly credential: string }
  /** Asks for the account feed (ARCH-PROTOCOL-071): every known project and
   *  its listed chats, as the lines of `account-feed.ts` until the
   *  connection closes. It opens no project. */
  | { readonly intent: "feed"; readonly credential: string }
  /** Removes the known project of id `project` when nothing uses it. */
  | { readonly intent: "forget"; readonly project: string; readonly credential: string }
  /** Asks for the rows of the Projects view, every project that has an entry,
   *  as the lines of `account-projects.ts` until the connection closes. The
   *  service reads the numbers of the rows only meanwhile. */
  | { readonly intent: "projects"; readonly credential: string }
  /** Lists or chooses entries for one terminal. The caller id spans its short-lived connections. */
  | { readonly intent: "offers"; readonly caller: string; readonly request: ProjectOfferRequest; readonly credential: string }
  /** Asks for one act on a project, and is answered once it is done or refused. */
  | { readonly intent: "project"; readonly request: AccountProjectRequest; readonly credential: string }

/** What a `forget` attach did. A project that is open, that is starting or
 *  closing, or that another Flywheel process has open is `in-use` and stays. */
export type ForgetProjectOutcome = "removed" | "unknown" | "in-use"

/** A request to one module's account-lifetime service, in that module's own
 *  vocabulary: the account socket carries it and does not read it. */
export interface AccountModuleRequest {
  readonly [key: string]: unknown
}

type AccountAttachReadResult =
  | { readonly kind: "pending" }
  | { readonly kind: "rejected" }
  | { readonly kind: "accepted"; readonly intent: "runtime" | "browser" | "look"; readonly explicitOpen?: boolean; readonly projectRoot: string; readonly project?: string; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "confirm-ended"; readonly projectRoot: string; readonly since: number; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "cutover"; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "restart"; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "client"; readonly host: ClientHost; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "module"; readonly module: string; readonly request: AccountModuleRequest; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "feed"; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "forget"; readonly project: string; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "projects"; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "offers"; readonly caller: string; readonly request: ProjectOfferRequest; readonly remainder: Uint8Array }
  | { readonly kind: "accepted"; readonly intent: "project"; readonly request: AccountProjectRequest; readonly remainder: Uint8Array }

export interface AccountAttachReader {
  readonly push: (chunk: Uint8Array) => AccountAttachReadResult
}

export type AccountAttachResponse =
  | ({ readonly kind: "phase" } & RuntimeStartupPhase)
  | { readonly kind: "starting" }
  /** The project is open, and protocol bytes follow a `runtime` or `look` attach. */
  | { readonly kind: "ready" }
  /** The answer to a `browser` attach: a link that lets one browser in once. */
  | { readonly kind: "browser"; readonly link: string }
  /** The answer to a `confirm-ended` attach: no owner that the person was asked about is recorded any more. */
  | { readonly kind: "confirmed" }
  /** `refusal` names a cause whose remedy is not the lane reset. */
  | { readonly kind: "failed"; readonly error: string; readonly refusal?: ServeStartRefusal }
  | { readonly kind: "busy" }
  | { readonly kind: "retiring" }
  /** The answer to a `client` attach. */
  | { readonly kind: "client"; readonly bundle: ClientBundle }
  /** One answer to a `module` attach, in the module's own vocabulary. */
  | { readonly kind: "answer"; readonly payload: unknown }
  /** The module service ended the request of a `module` attach. */
  | { readonly kind: "end" }
  /** The answer to a `forget` attach. */
  | { readonly kind: "forgot"; readonly outcome: ForgetProjectOutcome }
  /** The answer to a `project` attach. */
  | { readonly kind: "project"; readonly answer: AccountProjectAnswer }

type AccountAttachResponseReadResult =
  | { readonly kind: "pending" }
  | { readonly kind: "starting" }
  | { readonly kind: "ready"; readonly remainder: Uint8Array }
  | { readonly kind: "browser"; readonly link: string }
  | { readonly kind: "confirmed" }
  | { readonly kind: "failed"; readonly error: string; readonly refusal?: ServeStartRefusal }
  | { readonly kind: "busy" }
  | { readonly kind: "retiring" }
  | { readonly kind: "client"; readonly bundle: ClientBundle }
  | { readonly kind: "forgot"; readonly outcome: ForgetProjectOutcome }
  | { readonly kind: "project"; readonly answer: AccountProjectAnswer }

export interface AccountAttachResponseReader {
  readonly push: (chunk: Uint8Array) => AccountAttachResponseReadResult
}

interface UnknownAccountAttach {
  readonly [key: string]: unknown
}

/** Mint a 256-bit URL-safe credential for account-socket admission. */
export function newAccountAttachCredential(): string {
  return randomBytes(32).toString("base64url")
}

export function isClientIdentity(value: unknown): value is string {
  return typeof value === "string" && CLIENT_IDENTITY_PATTERN.test(value)
}

/** Encode the one JSON line that precedes protocol bytes on an account socket. */
export function encodeAccountAttach(attach: AccountAttach): string {
  const line = `${JSON.stringify({ flywheel: "account.attach", ...attach })}\n`
  if (encoder.encode(line).length - 1 > ACCOUNT_ATTACH_MAX_BYTES) throw new Error("AccountAttach exceeds the protocol bound")
  return line
}

/** Incrementally admit one account connection. Credential rejection happens
 * before project-root canonicalization, and accepted output retains every byte
 * after the JSON-line delimiter. */
export function createAccountAttachReader(options: {
  readonly credential: Redacted.Redacted<string>
  readonly canonicalizeProjectRoot: (projectRoot: string) => string
}): AccountAttachReader {
  let buffered = new Uint8Array(0)
  let settled: "accepted" | "rejected" | undefined

  return {
    push(chunk) {
      if (settled !== undefined) return { kind: "rejected" }
      const delimiter = chunk.indexOf(LINE_FEED)
      if (delimiter < 0 && buffered.length + chunk.length > ACCOUNT_ATTACH_MAX_BYTES) {
        settled = "rejected"
        return { kind: "rejected" }
      }

      const joined = new Uint8Array(buffered.length + chunk.length)
      joined.set(buffered)
      joined.set(chunk, buffered.length)
      const lineEnd = joined.indexOf(LINE_FEED)
      if (lineEnd < 0) {
        buffered = joined
        return { kind: "pending" }
      }
      if (lineEnd > ACCOUNT_ATTACH_MAX_BYTES) {
        settled = "rejected"
        return { kind: "rejected" }
      }

      const parsed = decodeAttach(joined.subarray(0, lineEnd))
      if (!parsed || !credentialMatches(Redacted.value(options.credential), parsed.credential)) {
        settled = "rejected"
        return { kind: "rejected" }
      }
      const remainder = joined.slice(lineEnd + 1)
      if (parsed.intent === "cutover" || parsed.intent === "restart" || parsed.intent === "feed" || parsed.intent === "projects") {
        settled = "accepted"
        return { kind: "accepted", intent: parsed.intent, remainder }
      }
      if (parsed.intent === "client") {
        settled = "accepted"
        return { kind: "accepted", intent: "client", host: parsed.host, remainder }
      }
      if (parsed.intent === "offers") {
        settled = "accepted"
        return { kind: "accepted", intent: "offers", caller: parsed.caller, request: parsed.request, remainder }
      }
      if (parsed.intent === "module") {
        settled = "accepted"
        return { kind: "accepted", intent: "module", module: parsed.module, request: parsed.request, remainder }
      }
      if (parsed.intent === "forget") {
        settled = "accepted"
        return { kind: "accepted", intent: "forget", project: parsed.project, remainder }
      }
      if (parsed.intent === "project") {
        settled = "accepted"
        return { kind: "accepted", intent: "project", request: parsed.request, remainder }
      }
      try {
        const projectRoot = options.canonicalizeProjectRoot(parsed.projectRoot)
        settled = "accepted"
        return parsed.intent === "confirm-ended"
          ? { kind: "accepted", intent: parsed.intent, projectRoot, since: parsed.since, remainder }
          : { kind: "accepted", intent: parsed.intent, projectRoot, ...(parsed.intent !== "look" && parsed.explicitOpen ? { explicitOpen: true } : {}), ...(parsed.project === undefined ? {} : { project: parsed.project }), remainder }
      } catch {
        settled = "rejected"
        return { kind: "rejected" }
      }
    },
  }
}

/** Encode one authenticated account-socket response. */
export function encodeAccountAttachResponse(response: AccountAttachResponse): string {
  switch (response.kind) {
    case "phase": {
      const { kind: _kind, ...phase } = response
      return encodeServeStatusRecord({ flywheel: "serve.startup.phase", ...phase })
    }
    case "failed":
      return `${JSON.stringify({ flywheel: "account.attach.failed", error: response.error, ...(response.refusal === undefined ? {} : { refusal: response.refusal }) })}\n`
    case "busy":
    case "retiring":
      // A cutover and a restart request share these answers.
      return `${JSON.stringify({ flywheel: `account.cutover.${response.kind}` })}\n`
    case "client":
      return `${JSON.stringify({ flywheel: "account.client", dir: response.bundle.dir, identity: response.bundle.identity })}\n`
    case "browser":
      return `${JSON.stringify({ flywheel: "account.browser", link: response.link })}\n`
    case "confirmed":
      return `${JSON.stringify({ flywheel: "account.ended.confirmed" })}\n`
    case "answer":
      return `${JSON.stringify({ flywheel: "account.module.answer", payload: response.payload })}\n`
    case "end":
      return `${JSON.stringify({ flywheel: "account.module.end" })}\n`
    case "forgot":
      return `${JSON.stringify({ flywheel: "account.forget", outcome: response.outcome })}\n`
    case "project":
      return `${JSON.stringify({ flywheel: "account.project", answer: response.answer })}\n`
    case "starting":
    case "ready":
      return `${JSON.stringify({ flywheel: `account.attach.${response.kind}` })}\n`
  }
}

/** Read responses and report every startup phase, preserving RPC bytes coalesced with ready.
 * Without a reporter, phase frames are consumed without notification. Malformed frames fail the attach. */
export function createAccountAttachResponseReader(onStartupPhase?: (phase: RuntimeStartupPhase) => void): AccountAttachResponseReader {
  let buffered = new Uint8Array(0)
  let settled = false
  const push = (chunk: Uint8Array): AccountAttachResponseReadResult => {
    if (settled) return { kind: "failed", error: "Account attach response is already settled" }
    const joined = new Uint8Array(buffered.length + chunk.length)
    joined.set(buffered)
    joined.set(chunk, buffered.length)
    const lineEnd = joined.indexOf(LINE_FEED)
    if (lineEnd < 0) {
      if (joined.length > ACCOUNT_ATTACH_MAX_BYTES) {
        settled = true
        return { kind: "failed", error: "Account attach response exceeds the protocol bound" }
      }
      buffered = joined
      return { kind: "pending" }
    }
    if (lineEnd > ACCOUNT_ATTACH_MAX_BYTES) {
      settled = true
      return { kind: "failed", error: "Account attach response exceeds the protocol bound" }
    }
    let value: unknown
    try {
      value = JSON.parse(decoder.decode(joined.subarray(0, lineEnd)))
    } catch {
      settled = true
      return { kind: "failed", error: "Account attach response is malformed" }
    }
    if (!isRecord(value)) {
      settled = true
      return { kind: "failed", error: "Account attach response is malformed" }
    }
    if (value.flywheel === "serve.startup.phase") {
      const record = decodeServeStatusLine(JSON.stringify(value))
      if (record?.flywheel !== "serve.startup.phase") {
        settled = true
        return { kind: "failed", error: "Account attach response is malformed" }
      }
      const { flywheel: _flywheel, ...phase } = record
      onStartupPhase?.(phase)
      buffered = joined.slice(lineEnd + 1)
      if (buffered.length === 0) return { kind: "pending" }
      return push(new Uint8Array(0))
    }
    if (value.flywheel === "account.attach.starting" && Object.keys(value).length === 1) {
      buffered = joined.slice(lineEnd + 1)
      if (buffered.length === 0) return { kind: "starting" }
      return push(new Uint8Array(0))
    }
    if (value.flywheel === "account.attach.ready" && Object.keys(value).length === 1) {
      settled = true
      return { kind: "ready", remainder: joined.slice(lineEnd + 1) }
    }
    if (value.flywheel === "account.browser" && Object.keys(value).length === 2 && typeof value.link === "string") {
      settled = true
      return { kind: "browser", link: value.link }
    }
    if (value.flywheel === "account.ended.confirmed" && Object.keys(value).length === 1) {
      settled = true
      return { kind: "confirmed" }
    }
    if (value.flywheel === "account.cutover.busy" && Object.keys(value).length === 1) {
      settled = true
      return { kind: "busy" }
    }
    if (value.flywheel === "account.cutover.retiring" && Object.keys(value).length === 1) {
      settled = true
      return { kind: "retiring" }
    }
    if (
      value.flywheel === "account.attach.failed"
      && typeof value.error === "string"
      && Object.keys(value).every((key) => key === "flywheel" || key === "error" || key === "refusal")
    ) {
      settled = true
      // A refusal of a kind this build does not know reads as the failure alone.
      const refusal = decodeServeStartRefusal(value.refusal)
      return { kind: "failed", error: value.error, ...(refusal === undefined ? {} : { refusal }) }
    }
    if (
      value.flywheel === "account.client"
      && Object.keys(value).length === 3
      && typeof value.dir === "string"
      && value.dir.length > 0
      && isClientIdentity(value.identity)
    ) {
      settled = true
      return { kind: "client", bundle: { dir: value.dir, identity: value.identity } }
    }
    if (value.flywheel === "account.forget" && Object.keys(value).length === 2 && (value.outcome === "removed" || value.outcome === "unknown" || value.outcome === "in-use")) {
      settled = true
      return { kind: "forgot", outcome: value.outcome }
    }
    const answer = value.flywheel === "account.project" ? decodeAccountProjectAnswer(value.answer) : undefined
    if (answer !== undefined) {
      settled = true
      return { kind: "project", answer }
    }
    settled = true
    return { kind: "failed", error: "Account attach response is malformed" }
  }
  return { push }
}

/** Receives one answer of a `module` attach as the account service sent it;
 *  the module's CLI decodes it into its own answer type. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: one answer line from the account service socket, which the module's CLI decodes
export type AccountModuleAnswerHandler = (answer: unknown) => void

type AccountModuleAnswerEvent =
  | { readonly kind: "answer"; readonly payload: unknown }
  | { readonly kind: "end" }
  | { readonly kind: "failed"; readonly error: string }

/** Reads the answers to a `module` attach: each chunk yields the whole lines
 *  it completed, in order. `end` and `failed` are each the last event; a
 *  line this build cannot read fails the request. */
interface AccountModuleAnswerReader {
  readonly push: (chunk: Uint8Array) => readonly AccountModuleAnswerEvent[]
}

export function createAccountModuleAnswerReader(): AccountModuleAnswerReader {
  let buffered = new Uint8Array(0)
  let settled = false
  return {
    push(chunk) {
      const events: AccountModuleAnswerEvent[] = []
      const fail = (error: string): readonly AccountModuleAnswerEvent[] => {
        settled = true
        return [...events, { kind: "failed", error }]
      }
      if (settled) return []
      const joined = new Uint8Array(buffered.length + chunk.length)
      joined.set(buffered)
      joined.set(chunk, buffered.length)
      let start = 0
      for (let lineEnd = joined.indexOf(LINE_FEED); lineEnd >= 0; lineEnd = joined.indexOf(LINE_FEED, start)) {
        if (lineEnd - start > ACCOUNT_MODULE_ANSWER_MAX_BYTES) return fail("Account module answer exceeds the protocol bound")
        let value: unknown
        try {
          value = JSON.parse(decoder.decode(joined.subarray(start, lineEnd)))
        } catch {
          return fail("Account module answer is malformed")
        }
        start = lineEnd + 1
        if (!isRecord(value)) return fail("Account module answer is malformed")
        if (value.flywheel === "account.module.answer" && Object.keys(value).length === 2 && "payload" in value) {
          events.push({ kind: "answer", payload: value.payload })
          continue
        }
        if (value.flywheel === "account.module.end" && Object.keys(value).length === 1) {
          settled = true
          return [...events, { kind: "end" }]
        }
        if (value.flywheel === "account.attach.failed" && typeof value.error === "string") return fail(value.error)
        return fail("Account module answer is malformed")
      }
      buffered = joined.slice(start)
      if (buffered.length > ACCOUNT_MODULE_ANSWER_MAX_BYTES) return fail("Account module answer exceeds the protocol bound")
      return events
    },
  }
}

function decodeAttach(bytes: Uint8Array): AccountAttach | undefined {
  let value: unknown
  try {
    value = JSON.parse(decoder.decode(bytes))
  } catch {
    return undefined
  }
  if (!isRecord(value) || value.flywheel !== "account.attach" || typeof value.credential !== "string") return undefined
  const keys = Object.keys(value).length
  if ((value.intent === "cutover" || value.intent === "restart" || value.intent === "feed" || value.intent === "projects") && keys === 3) {
    return { intent: value.intent, credential: value.credential }
  }
  if (value.intent === "forget" && keys === 4 && typeof value.project === "string" && value.project.length > 0) {
    return { intent: "forget", project: value.project, credential: value.credential }
  }
  if (value.intent === "offers" && keys === 5 && typeof value.caller === "string" && value.caller.length > 0) {
    const request = decodeProjectOfferRequest(value.request)
    return request && { intent: "offers", caller: value.caller, request, credential: value.credential }
  }
  if (value.intent === "project" && keys === 4) {
    const request = decodeAccountProjectRequest(value.request)
    return request && { intent: "project", request, credential: value.credential }
  }
  if (value.intent === "client" && keys === 4 && value.host === "editor") {
    return { intent: "client", host: value.host, credential: value.credential }
  }
  if (value.intent === "module" && keys === 5 && typeof value.module === "string" && value.module.length > 0 && isRecord(value.request)) {
    return { intent: "module", module: value.module, request: value.request, credential: value.credential }
  }
  if (value.intent === "confirm-ended" && keys === 5 && typeof value.projectRoot === "string" && typeof value.since === "number") {
    return { intent: "confirm-ended", projectRoot: value.projectRoot, since: value.since, credential: value.credential }
  }
  if ((value.intent === "runtime" || value.intent === "browser" || value.intent === "look") && typeof value.projectRoot === "string") {
    const { intent, projectRoot, project, credential, explicitOpen } = value
    if (project !== undefined && (typeof project !== "string" || !project)) return undefined
    if (explicitOpen !== undefined && (intent === "look" || typeof explicitOpen !== "boolean")) return undefined
    if (keys !== 4 + Number(project !== undefined) + Number(explicitOpen !== undefined)) return undefined
    return { intent, projectRoot, credential, ...(project === undefined ? {} : { project }), ...(explicitOpen ? { explicitOpen } : {}) }
  }
  return undefined
}

function isRecord(value: unknown): value is UnknownAccountAttach {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function credentialMatches(expected: string, offered: string): boolean {
  const expectedDigest = createHash("sha256").update(expected).digest()
  const offeredDigest = createHash("sha256").update(offered).digest()
  return timingSafeEqual(expectedDigest, offeredDigest)
}
