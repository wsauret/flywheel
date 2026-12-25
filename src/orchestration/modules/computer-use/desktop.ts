import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { ensurePrivateRootDirectoryAsync } from "../../../infra/platform/files/private-path.js"
import { readFileUnder, writeFileUnder } from "../../../infra/platform/files/write-file-under.js"
import { agentDesktopPath } from "../../../infra/platform/native-assets.js"
import { abortableSleep, mergeAbortSignals } from "../../../infra/timing/abort.js"
import type { ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"
import { changesApp, computerAction, DEFAULT_WAIT_MS, type AppAction, type DesktopCommand } from "./actions.js"
import { actionEnd, decodeAnswer, INCONSISTENT, readingFailure, readingNotices, replyText, snapshotHeader, windowName, type Failure, type Reply, type Snapshot } from "./output.js"
import { windowPicture, windowPoint, type Capture, type PicturePosition } from "./picture.js"
import { difference, readingLines, sameLines, type ReadingLine } from "./reading.js"

/** The pause between two readings of a window that may still change. */
const SETTLE_PAUSE_MS = 300
/** How long after its action a window may keep changing before the agent gets the text as it is. */
const SETTLE_LIMIT_MS = 3_000
/** The readings and pictures that one agent can still refer to. A ref map takes up to 1 MiB. */
const KEPT = 32

interface DesktopHost {
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly now: () => number
  readonly platform: NodeJS.Platform
}

/** The refs of one reading, which the program resolves only from its own file. */
interface RefMap {
  readonly path: string
  readonly bytes: Buffer
  /** The window that the reading was asked for. */
  readonly window: string
}

/** A reading of a whole window, with the file that resolves its refs. */
interface WindowReading {
  readonly ok: true
  readonly snapshot: Snapshot
  readonly lines: readonly ReadingLine[]
  readonly refs: Buffer
}

/** Keeps the newest entries and drops the oldest one. */
function newest<Value>() {
  const entries = new Map<string, Value>()
  return {
    get: (key: string) => entries.get(key),
    set(key: string, value: Value): void {
      entries.delete(key)
      entries.set(key, value)
      const [oldest] = entries.keys()
      if (entries.size > KEPT && oldest !== undefined) entries.delete(oldest)
    },
  }
}

const refMapPath = (snapshotId: string) => `snapshots/${snapshotId}/refmap.json`

/** The file that a reply leaves in the private directory, with the limit that the pinned CLI sets for it. */
function fileOf({ data }: Reply): { readonly path: string; readonly maxBytes: number } | undefined {
  if ("path" in data) return { path: data.path, maxBytes: 64 * 1024 * 1024 }
  return "snapshot_id" in data && data.snapshot_id ? { path: refMapPath(data.snapshot_id), maxBytes: 1024 * 1024 } : undefined
}

function environment(home: string, privateTemporary: boolean) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENT_DESKTOP_|RUST_LOG$)/i.test(key)))
  env.AGENT_DESKTOP_HOME = home
  // macOS screencapture writes a temporary PNG. Keep it under the same cleanup on interrupt.
  if (privateTemporary) env.TMPDIR = home
  return env
}

const failed = (content: string): ToolResult => ({ outcome: "error", content })

/** Operates the desktop for one agent, with one owned process for each step. What the agent read stays in memory, so a
 *  later action can use its refs, show what changed since, and take a point of its last picture.
 *  A run can end without an abort, so no on-disk state waits for a disposal signal. */
export function createDesktop(runOwnedCommand: OwnedCommandRunner, host: Partial<DesktopHost> = {}) {
  const { sleep = abortableSleep, now = () => performance.now(), platform = process.platform } = host
  const refMaps = newest<RefMap>()
  /** The last whole reading of each window, by window ID. */
  const known = newest<readonly ReadingLine[]>()
  const pictures = newest<PicturePosition>()

  /** Runs one command in its own private directory. Rejects only when `signal` aborts or the program is not installed. */
  async function run({ argv, stdin }: Pick<DesktopCommand, "argv" | "stdin">, signal: AbortSignal, refs?: RefMap): Promise<{ answer: Reply | Failure; file?: Buffer }> {
    const executable = agentDesktopPath()
    // SAFETY: computerAction puts the CLI command first in every validated action.
    const command = argv[0]!
    const home = await mkdtemp(join(tmpdir(), "fw-desktop-"))
    try {
      await ensurePrivateRootDirectoryAsync(home)
      if (refs) writeFileUnder(home, refs.path, refs.bytes)
      const result = await runOwnedCommand([executable, ...argv], {
        cwd: home,
        env: environment(home, command === "screenshot" && platform === "darwin"),
        stdin,
        signal,
        onPayloadExit: "end-descendants",
        // Physical typing gets a per-character budget upstream. An action also reads the window before and after it, and
        // the whole call must settle before the dispatcher's watchdog.
        timeoutMs: command === "type" ? 80_000 : 20_000,
        maxOutputBytes: 4_000_000,
      })
      signal.throwIfAborted()
      const answer = decodeAnswer(command, result, platform)
      const left = answer.ok ? fileOf(answer) : undefined
      if (!left) return { answer }
      const file = readFileUnder(home, left.path, { maxBytes: left.maxBytes })
      if (!file) throw new Error("The program left no file")
      return { answer, file }
    } catch {
      signal.throwIfAborted()
      return { answer: { ok: false, reason: "Could not complete the desktop command or read its private state. Check the Flywheel installation and temporary directory access." } }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  function keepRefs(snapshotId: string, bytes: Buffer, window: string): void {
    refMaps.set(snapshotId, { path: refMapPath(snapshotId), bytes, window })
  }

  async function readWindow(window: string, signal: AbortSignal): Promise<WindowReading | Failure> {
    const { answer, file } = await run(computerAction({ action: "snapshot", windowId: window }), signal)
    if (!answer.ok) return answer
    if (answer.command !== "snapshot" || !file) return INCONSISTENT
    return { ok: true, snapshot: answer.data, lines: readingLines(answer.data.tree), refs: file }
  }

  /** Reads the window until its text settles and says how it differs from `before`. Only the reading that the agent
   *  sees keeps its refs. */
  async function change(window: string, before: readonly ReadingLine[] | undefined, signal: AbortSignal, acted: boolean): Promise<string> {
    const start = now()
    let last = await readWindow(window, signal)
    let settled = false
    while (last.ok) {
      await sleep(SETTLE_PAUSE_MS, signal)
      const next = await readWindow(window, signal)
      settled = next.ok && sameLines(last.lines, next.lines)
      last = next
      if (settled || now() - start >= SETTLE_LIMIT_MS) break
    }
    if (!last.ok) return `The window could not be read after that. ${last.reason}`
    const { snapshot, lines, refs } = last
    known.set(window, lines)
    const name = windowName(window, snapshot)
    const restless = settled ? [] : ["It was still changing."]
    if (before && sameLines(before, lines)) return [`The text of window ${name} did not change.${acted ? " An effect can be late or visible only in a picture, so use wait or screenshot before you repeat the action." : ""}`, ...restless].join("\n")
    keepRefs(snapshot.snapshot_id, refs, window)
    const changed = before && difference(before, lines)
    return [
      changed ? `Changed in window ${name}:` : `Window ${name} now:`, ...readingNotices(snapshot),
      ...changed ? [changed] : lines.map(({ text }) => text), ...restless,
    ].join("\n")
  }

  async function pictureOf(window: string, bytes: Buffer, capture: Capture) {
    const picture = await windowPicture(window, bytes, capture)
    if (picture) pictures.set(window, picture.position)
    return picture
  }

  async function act(call: AppAction, command: DesktopCommand, signal: AbortSignal): Promise<ToolResult> {
    const refs = "ref" in call ? refMaps.get(call.ref.slice(1, call.ref.indexOf(":"))) : undefined
    const window = "ref" in call ? refs?.window : call.windowId
    if (window === undefined) return failed("This ref is no longer kept. Nothing was sent. Read the window again and use the new ref.")
    const argv = [...command.argv]
    if (call.action === "clickPoint") {
      const position = pictures.get(window)
      if (!position) return failed("Take a screenshot of this window first. x and y are pixels of that picture. Nothing was sent.")
      // One argument, because a point left of the window starts with a minus sign, like an option.
      argv.push(`--window-xy=${windowPoint(position, call.x, call.y, platform)}`)
    }
    let before = known.get(window)
    if (!before) {
      const reading = await readWindow(window, signal)
      if (reading.ok) before = reading.lines
    }
    const { answer } = await run({ ...command, argv }, signal, refs)
    const { text, reached } = actionEnd(answer)
    const outcome = answer.ok ? "ok" : "error"
    if (!reached) return { outcome, content: text }
    const content = `${text}\n${await change(window, before, signal, true)}`
    if (call.action !== "clickPoint") return { outcome, content }
    const shot = await run(computerAction({ action: "screenshot", windowId: window }), signal)
    const picture = shot.answer.ok && shot.answer.command === "screenshot" && shot.file ? await pictureOf(window, shot.file, shot.answer.data) : undefined
    return { outcome, content: picture ? [picture.image, { type: "text", text: `${content}\n${picture.text}` }] : content }
  }

  async function perform(command: DesktopCommand, signal: AbortSignal): Promise<ToolResult> {
    const { call } = command
    if (changesApp(call)) return act(call, command, signal)
    const window = "windowId" in call ? call.windowId : undefined
    const { answer, file } = await run(command, signal)
    if (!answer.ok) {
      if (call.action !== "wait" || (answer.code !== undefined && answer.code !== "TIMEOUT")) return failed(readingFailure(answer))
      const end = answer.code === undefined ? answer.reason : `${JSON.stringify(call.query)} did not appear within ${call.timeoutMs ?? DEFAULT_WAIT_MS} ms.`
      return failed(`${end}\n${await change(call.windowId, known.get(call.windowId), signal, false)}`)
    }
    if (answer.command === "screenshot") {
      const picture = window && file ? await pictureOf(window, file, answer.data) : undefined
      if (!picture) return failed("Cannot decode or confirm the window image. Inspect controls with a snapshot instead.")
      return { outcome: "ok", content: [picture.image, { type: "text", text: picture.text }] }
    }
    if (window && file && "snapshot_id" in answer.data && answer.data.snapshot_id) keepRefs(answer.data.snapshot_id, file, window)
    if (answer.command === "snapshot") {
      const lines = readingLines(answer.data.tree)
      if (call.action === "snapshot" && !call.interactive && (call.surface ?? "window") === "window") known.set(call.windowId, lines)
      return { outcome: "ok", content: [snapshotHeader(answer.data), ...readingNotices(answer.data), ...lines.map(({ text }) => text)].join("\n") }
    }
    const text = replyText(answer)
    return { outcome: "ok", content: call.action === "wait" ? `${text}\n${await change(call.windowId, known.get(call.windowId), signal, false)}` : text }
  }

  return {
    /** Performs one validated call. An abort at any step ends it as interrupted, because the action may have started. */
    async execute(command: DesktopCommand, context: ToolContext): Promise<ToolResult> {
      const signal = mergeAbortSignals(context.signal, context.disposalSignal) ?? new AbortController().signal
      const interrupted: ToolResult = { outcome: "interrupted", content: "Computer use was interrupted. Delivery is unknown. Inspect the app before repeating the action." }
      if (signal.aborted) return interrupted
      try {
        const result = await perform(command, signal)
        return signal.aborted ? interrupted : result
      } catch (error) {
        if (signal.aborted) return interrupted
        throw error
      }
    },
  }
}
