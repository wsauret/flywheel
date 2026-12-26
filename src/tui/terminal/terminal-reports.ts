import { createEffect, createMemo, onCleanup, type Accessor } from "solid-js"
import { Log } from "../../infra/diagnostics/log.js"
import { redactSecrets } from "../../infra/redact-secrets.js"
import { createDesktopPages } from "../../protocol/client/chat/desktop-pages.js"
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

/**
 * Everything the terminal tells the terminal program that hosts it: desktop
 * pages and the program status.
 *
 * Pages: while `paging` holds, the terminal pages once for each question
 * any session starts to wait on, a workflow agent or a subagent that no view
 * shows among them, and once for each chat that stops for the person unread.
 * Questions that wait and chats that stopped when paging turns on are a
 * baseline.
 *
 * Status (PI-INTERACTION-196): one OSC 7501 root record, always on. The
 * first chat that needs the person decides it, in the order of the Needs you
 * list: a question blocks, an unread stop is done, and an unread stop on an
 * error or a refusal is an error. Otherwise a busy open tab is working, and
 * otherwise the terminal is idle. A report is written only when it changes,
 * and the record is cleared when the shell goes away or the terminal exits.
 * Terminals that do not know the sequence ignore it.
 *
 * Both write through one frame-safe writer on the renderer's NativeSession.
 * A page is never dropped, and a status keeps only its latest value.
 */
export function createTerminalReports(deps: {
  readonly output: NativeOutput
  readonly renderer: { readonly isDestroyed: boolean }
  readonly client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  /** The row the terminal holds for a session, which names a page or a
   *  status without a read. */
  readonly row: (sessionId: string) => Pick<SessionRow, "title" | "shortTitle"> | undefined
  readonly paging: Accessor<boolean>
  readonly needsYou: Accessor<NeedsYou>
  readonly tabs: Accessor<readonly { readonly title: string; readonly isBusy: boolean }[]>
}): void {
  const writer = createTerminalWriter(deps.output, deps.renderer)

  createEffect(() => {
    if (!deps.paging()) return
    onCleanup(createDesktopPages({
      client: deps.client,
      heldRow: deps.row,
      show: (notice) => { writer.append(pageSequence(notice.title, notice.body)) },
      // At most one record for each question or stop: about ten stops a day.
      decided: ({ decision, sessionId, kind }) => { log.info(decision === "shown" ? "desktop page shown" : "desktop page suppressed", { sessionId, kind }) },
    }))
  })

  // A string memo, so an equal report reruns nothing downstream.
  const status = createMemo(() => {
    const needsYou = deps.needsYou()
    const first = needsYou.rows[0]
    if (first !== undefined) {
      const state = first.kind === "question" ? "blocked:kind=question" : first.stopped.ending.kind === "completed" ? "done" : "error"
      if (needsYou.count > 1) return statusPairs(state, `${needsYou.count} sessions need you`)
      const row = deps.row(first.sessionId)
      const name = chatName(row && effectiveSessionShortTitle(row.title, row.shortTitle))
      return statusPairs(state, `${name} ${first.kind === "question" ? "asks a question" : state === "done" ? "finished" : "failed"}`)
    }
    const busy = deps.tabs().filter((tab) => tab.isBusy)
    const only = busy.length === 1 ? busy[0] : undefined
    if (only !== undefined) return statusPairs("working", `${chatName(only.title)} is working`)
    if (busy.length > 1) return statusPairs("working", `${busy.length} sessions working`)
    return statusPairs("idle")
  })
  let cleared = false
  createEffect(() => {
    const pairs = status()
    if (!cleared) writer.replace(statusSequence(pairs))
  })
  const clear = (): void => {
    if (cleared || deps.renderer.isDestroyed) return
    cleared = true
    writer.replace(statusSequence("state=clear"))
  }
  onCleanup(clear)
  // The renderer is destroyed before the shell unmounts at exit, so the
  // record is cleared first, and the exit waits for the bytes to drain.
  registerPreExitCleanup(async () => {
    clear()
    await deps.output.idle()
  })
}
