import type { CliRenderer } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { Log } from "../../infra/diagnostics/log.js"
import { redactSecrets } from "../../infra/redact-secrets.js"
import { createDesktopPages } from "../../protocol/client/chat/desktop-pages.js"
import type { StoppedChat } from "../../protocol/session/unread-protocol-types.js"
import type { NeedsYou } from "../../protocol/client/session/needs-you.js"
import { effectiveSessionShortTitle, type AttachedRuntimeClient, type SessionRow } from "../../protocol/runtime/app-service-types.js"
import { registerPreExitCleanup } from "./exit.js"
import { createTerminalWriter, type NativeOutput } from "./terminal-writer.js"

const log = Log.create({ service: "desktop-pages" })

const PAGE_BODY_LIMIT = 200
/** A status names at most this much of a chat's title, which keeps its
 *  message far below the protocol's 2048 decoded bytes. */
const STATUS_TITLE_LIMIT = 120
const encoder = new TextEncoder()

/** Inside tmux or GNU screen, a control sequence reaches the outer terminal
 *  only through a DCS passthrough, which doubles every ESC it carries. */
function passthrough(sequence: string): Uint8Array {
  const wrapped = process.env.TMUX || process.env.STY ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : sequence
  return encoder.encode(wrapped)
}

/** One OSC 777 desktop notice. The fields are positional, split on `;` and
 *  ended by BEL, so each field loses its secrets, delimiters, and control
 *  bytes: run output must not leak a key or break or inject a sequence. */
function pageSequence(title: string, body: string): Uint8Array {
  const line = body.replace(/\s+/g, " ").trim()
  const short = line.length > PAGE_BODY_LIMIT ? `${line.slice(0, PAGE_BODY_LIMIT - 1)}…` : line
  // eslint-disable-next-line no-control-regex -- deliberately matching C0 controls + ST
  const field = (text: string) => redactSecrets(text).replace(/[\x00-\x1f\x9c;]/g, " ").trim()
  return passthrough(`\x1b]777;notify;${field(title)};${field(short)}\x07`)
}

/** One OSC 7501 Program Status Protocol report for the root record. */
function statusSequence(pairs: string): Uint8Array {
  return passthrough(`\x1b]7501;${pairs}\x1b\\`)
}

/** The pairs of a report. Each report replaces the record, so every report
 *  names the app. A message is base64 UTF-8. */
function statusPairs(state: string, message?: string): string {
  const pairs = `state=${state}:app=flywheel`
  return message === undefined ? pairs : `${pairs}:msg=${Buffer.from(message).toString("base64")}`
}

/** What the status calls one chat: its short title, as its tab shows it, on
 *  one line with no control character, which the protocol requires, and no
 *  secret, as a page shows it. */
function chatName(title: string | undefined): string {
  const name = redactSecrets(title || "A session").replace(/[\p{Cc}\s]+/gu, " ").trim()
  return name.length > STATUS_TITLE_LIMIT ? `${name.slice(0, STATUS_TITLE_LIMIT - 1)}…` : name
}

/** A bare reply advertises the original protocol. Optional lists replace,
 *  rather than extend, those defaults. Flywheel only reports question blocks. */
function advertisedStates(reply: string): ReadonlySet<string> {
  const [marker, ...pairs] = reply.split(":")
  if (marker !== "?") return new Set()
  let states = new Set(["idle", "working", "blocked", "done", "error"])
  let questions = true
  for (const pair of pairs) {
    const match = /^([a-z]+) *= *([A-Za-z0-9_.,+/=-]*)$/.exec(pair.trim())
    if (!match) return new Set()
    const [, key, value] = match
    if (key !== "states" && key !== "kinds") continue
    if (!value || !/^[a-z][a-z0-9_-]*(,[a-z][a-z0-9_-]*)*$/.test(value)) return new Set()
    const list = new Set(value.split(","))
    if (key === "states") states = list
    else questions = list.has("question")
  }
  if (!questions) states.delete("blocked")
  return states
}

function alertState(stop: StoppedChat | undefined) {
  return !stop ? "blocked" : stop.ending.kind === "completed" ? "done" : "error"
}

/** Query the host once per attach. Report one aggregate of supported alerts
 *  (PI-INTERACTION-196), and use eligible desktop pages for the rest.
 *  The caller starts detection once after the first frame. Until then the
 *  pager already tracks live alerts and can cancel those resolved early. */
export function createTerminalReports(deps: {
  readonly output: NativeOutput
  readonly renderer: Pick<CliRenderer, "isDestroyed" | "subscribeOsc">
  readonly desktopOnly: Accessor<boolean | undefined>
  readonly listed: (sessionId: string) => boolean
  readonly client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  /** The row the terminal holds for a session, which names a page or a
   *  status without a read. */
  readonly row: (sessionId: string) => Pick<SessionRow, "title" | "shortTitle"> | undefined
  readonly paging: Accessor<boolean>
  readonly needsYou: Accessor<NeedsYou>
  readonly tabs: Accessor<readonly { readonly title: string; readonly isBusy: boolean }[]>
}): () => void {
  const writer = createTerminalWriter(deps.output, deps.renderer)
  const [states, setStates] = createSignal<ReadonlySet<string>>()
  const alertStates = createMemo(() => deps.desktopOnly() === false ? states() : undefined)
  const detection = Promise.withResolvers<void>()
  let closed = false
  let cancelProbe: (() => void) | undefined

  createEffect(() => {
    if (!deps.paging()) return
    onCleanup(createDesktopPages({
      client: deps.client,
      heldRow: deps.row,
      shouldPage: (id, stop) => {
        // Question patches can precede the waiting set. The listing rule,
        // not the title cache, distinguishes chats from hidden child agents.
        const fallback = () => !closed && (!alertStates()?.has(alertState(stop)) || !deps.listed(id))
        return states() ? fallback() : detection.promise.then(fallback)
      },
      show: (notice) => { if (!closed) writer.append(pageSequence(notice.title, notice.body)) },
      // At most one record for each question or stop: about ten stops a day.
      decided: ({ decision, sessionId, kind }) => { log.info(decision === "shown" ? "desktop page shown" : "desktop page suppressed", { sessionId, kind }) },
    }))
  })

  // A string memo, so an equal report reruns nothing downstream.
  const status = createMemo(() => {
    const supported = states()
    if (!supported?.size) return undefined
    const rows = alertStates() ? deps.needsYou().rows : []
    const alerts = supported.has("blocked") && supported.has("done") && supported.has("error")
      ? rows
      : rows.filter((row) => supported.has(alertState(row.kind === "stopped" ? row.stopped : undefined)))
    const first = alerts[0]
    if (first !== undefined) {
      const state = first.kind === "question" ? "blocked:kind=question" : alertState(first.stopped)
      if (alerts.length > 1) return statusPairs(state, `${alerts.length} sessions need you`)
      const row = deps.row(first.sessionId)
      const name = chatName(row && effectiveSessionShortTitle(row.title, row.shortTitle))
      return statusPairs(state, `${name} ${first.kind === "question" ? "asks a question" : state === "done" ? "finished" : "failed"}`)
    }
    if (supported.has("working")) {
      const busy = deps.tabs().filter((tab) => tab.isBusy)
      const only = busy.length === 1 ? busy[0] : undefined
      if (only !== undefined) return statusPairs("working", `${chatName(only.title)} is working`)
      if (busy.length > 1) return statusPairs("working", `${busy.length} sessions working`)
    }
    return supported.has("idle") ? statusPairs("idle") : undefined
  })
  let reported = false
  createEffect(() => {
    const pairs = status()
    if (closed || (!reported && !pairs)) return
    reported = pairs !== undefined
    writer.replace(statusSequence(pairs ?? "state=clear"))
  })
  const clear = (): void => {
    if (closed) return
    closed = true
    cancelProbe?.()
    detection.resolve()
    if (reported && !deps.renderer.isDestroyed) writer.replace(statusSequence("state=clear"))
  }
  onCleanup(clear)
  // The renderer is destroyed before the shell unmounts at exit, so the
  // record is cleared first, and the exit waits for the bytes to drain.
  registerPreExitCleanup(async () => {
    clear()
    await deps.output.idle()
  })

  return () => {
    if (closed) return
    const finish = (result: ReadonlySet<string>) => {
      cancelProbe?.()
      setStates(result)
      detection.resolve()
    }
    const timer = setTimeout(() => finish(new Set()), 500)
    const unsubscribe = deps.renderer.subscribeOsc((sequence) => {
      // OpenTUI delivers a complete OSC including its introducer and terminator.
      // oxlint-disable-next-line no-control-regex -- OSC 7501, terminated by ST or BEL
      const reply = /^\x1b\]7501;(.+)(?:\x1b\\|\x07)$/.exec(sequence)
      if (reply?.[1]) finish(advertisedStates(reply[1]))
    })
    cancelProbe = () => {
      clearTimeout(timer)
      unsubscribe()
      cancelProbe = undefined
    }
    writer.append(statusSequence("?"))
  }
}
