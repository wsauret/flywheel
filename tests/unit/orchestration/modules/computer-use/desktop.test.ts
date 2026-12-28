import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sharp from "sharp"
import * as assets from "../../../../../src/infra/platform/native-assets.js"
import { writeFileUnder } from "../../../../../src/infra/platform/files/write-file-under.js"
import { SECRET_REPLACEMENT } from "../../../../../src/infra/redact-secrets.js"
import { limitOutput } from "../../../../../src/orchestration/agent-runtime/tools/results/truncation.js"
import type { ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { computerAction } from "../../../../../src/orchestration/modules/computer-use/actions.js"
import { createDesktop } from "../../../../../src/orchestration/modules/computer-use/desktop.js"
import type { OwnedCommandOptions, OwnedCommandResult } from "../../../../../src/infra/owned-command.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const windowId = "w-42"
interface Disposition { readonly delivery: string; readonly retry: string }
const unverified: Disposition = { delivery: "delivered_unverified", retry: "unsafe" }
const refused: Disposition = { delivery: "not_delivered", retry: "safe" }

function reply<Data>(command: string, data: Data) {
  return ownedCommandResult(JSON.stringify({ version: "2.7", ok: true, command, data }))
}
function failure<Details>(command: string, code: string, message: string, disposition: Disposition = refused, details?: Details) {
  return ownedCommandResult(JSON.stringify({ version: "2.7", ok: false, command, error: { code, message, disposition, details } }), 1)
}

interface FakeNode { role: string; ref_id?: string; children?: readonly FakeNode[]; [field: string]: unknown }
const button = (name: string, ref?: string): FakeNode => ({ role: "button", name, ...ref ? { ref_id: ref } : {} })
const status = (name: string): FakeNode => ({ role: "statictext", name })
/** Controls that stay the same, so that a change is shorter than the whole text. */
const steady = ["One", "Two", "Three", "Four", "Five"].map(name => button(name))

/** Stands in for the pinned program. `view` gives the controls of reading `n`, counted from 1, or a whole reply. Each
 *  reading gets its own ref map, and `respond` answers every other command. */
function fakeProgram(
  view: (n: number) => readonly FakeNode[] | OwnedCommandResult,
  respond: (command: string, options: OwnedCommandOptions) => OwnedCommandResult | Promise<OwnedCommandResult> = command => reply(command, { action: command, disposition: unverified }),
) {
  let readings = 0
  const { run, calls } = fakeOwnedCommandRunner(async ([, command = ""], options) => {
    if (!options?.cwd) throw new Error("no private state root")
    if (command !== "snapshot") return respond(command, options)
    const n = ++readings
    const children = view(n)
    if ("exitCode" in children) return children
    const id = `read${n}`
    writeFileUnder(options.cwd, `snapshots/${id}/refmap.json`, `refs of ${id}`)
    const qualify = ({ ref_id, children: inside, ...node }: FakeNode): FakeNode => ({
      ...node, ...ref_id ? { ref_id: `@${id}:${ref_id}` } : {}, ...inside ? { children: inside.map(qualify) } : {},
    })
    return reply(command, {
      app: "Editor", window: { id: windowId, title: "Doc" }, complete: true, ref_count: 1, snapshot_id: id,
      tree: qualify({ role: "window", name: "Doc", children }),
    })
  })
  return { run, commands: () => calls.map(({ command }) => command[1]), calls }
}

/** A clock that only a pause moves. */
function fakeHost(platform: NodeJS.Platform = "darwin") {
  let time = 0
  return { now: () => time, sleep: async (ms: number) => { time += ms }, platform }
}

type Desktop = ReturnType<typeof createDesktop>
const act = <Input>(desktop: Desktop, input: Input, context = makeContext()) => desktop.execute(computerAction(input), context)
const text = ({ content }: ToolResult) => typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n")

describe("desktop command boundary", () => {
  const temporaryDirectory = temporaryDirectories()
  const executable = "/scratch/automation/program"
  let path: ReturnType<typeof spyOn<typeof assets, "agentDesktopPath">>
  beforeEach(() => {
    path = spyOn(assets, "agentDesktopPath").mockReturnValue(executable)
  })
  afterEach(() => {
    path.mockRestore()
  })

  test("shows only what an action changed, with the refs of the new controls", async () => {
    const before = [button("Far", "e1"), button("Near", "e2"), status("Ready"), button("Add", "e3")]
    const after = [button("Far", "e1"), button("Near", "e2"), status("Added"), button("Undo", "e3"), button("Add", "e4")]
    const { run, commands } = fakeProgram(n => n === 1 ? before : after)
    const desktop = createDesktop(run, fakeHost())
    expect(text(await act(desktop, { action: "snapshot", windowId }))).toBe([
      'Window w-42 "Doc" of "Editor"', 'window "Doc"', '  button "Far" @read1:e1', '  button "Near" @read1:e2', '  statictext "Ready"', '  button "Add" @read1:e3',
    ].join("\n"))
    const result = await act(desktop, { action: "click", ref: "@read1:e3" })
    expect(result.outcome).toBe("ok")
    expect(text(result)).toBe([
      "Sent. The program could not confirm the effect.",
      'Changed in window w-42 "Doc":',
      '    button "Near" @read3:e2', '-   statictext "Ready"', '+   statictext "Added"', '+   button "Undo" @read3:e3', '    button "Add" @read3:e4',
    ].join("\n"))
    expect(commands()).toEqual(["snapshot", "click", "snapshot", "snapshot"])
  })

  test("waits for a late effect, reads a window that it does not know first, and says when nothing changed", async () => {
    const { run, commands } = fakeProgram(n => [...steady, status(n <= 2 ? "Old" : "New")])
    const desktop = createDesktop(run, fakeHost())
    const late = text(await act(desktop, { action: "press", windowId, key: "return" }))
    expect(late).toContain('+   statictext "New"')
    expect(late).not.toContain("still changing")
    expect(commands()).toEqual(["snapshot", "press", "snapshot", "snapshot", "snapshot"])
    expect(text(await act(desktop, { action: "press", windowId, key: "return" }))).toEndWith(
      '\nThe text of window w-42 "Doc" did not change. An effect can be late or visible only in a picture, so use wait or screenshot before you repeat the action.',
    )
  })

  test("stops reading a window that never settles and says so", async () => {
    const { run, commands } = fakeProgram(n => [...steady, status(`Second ${n}`)])
    const result = text(await act(createDesktop(run, fakeHost()), { action: "press", windowId, key: "return" }))
    // One reading before the action, then one at once and one after each of the ten pauses that fill the limit.
    expect(commands()).toHaveLength(13)
    expect(result).toContain('+   statictext "Second 12"')
    expect(result).toEndWith("\nIt was still changing.")
  })

  test("reads the window after every end of an action except one that sent nothing", async () => {
    const uncertain = { delivery: "delivery_uncertain", retry: "unsafe" }
    for (const [end, said] of [
      [failure("click", "TIMEOUT", "Action timed out", uncertain), "TIMEOUT: Action timed out. It may have reached the app."],
      [{ ...ownedCommandResult(), timedOut: true }, "Computer use timed out. It may have reached the app."],
      [ownedCommandResult("private raw output"), "No readable desktop response. It may have reached the app."],
    ] as const) {
      const { run } = fakeProgram(n => [button("Save", "e1"), ...steady, ...n === 1 ? [] : [status("Saved")]], () => end)
      const desktop = createDesktop(run, fakeHost())
      await act(desktop, { action: "snapshot", windowId })
      const result = await act(desktop, { action: "click", ref: "@read1:e1" })
      expect(result.outcome).toBe("error")
      expect(text(result)).toStartWith(`${said}\nChanged in window w-42 "Doc":`)
      expect(text(result)).toContain('+   statictext "Saved"')
    }
    const { run, commands } = fakeProgram(() => [button("Save", "e1")], () => failure("click", "POLICY_DENIED", "click raises a window"))
    const desktop = createDesktop(run, fakeHost())
    await act(desktop, { action: "snapshot", windowId })
    expect(text(await act(desktop, { action: "click", ref: "@read1:e1" }))).toBe(
      "POLICY_DENIED: click raises a window. Nothing was sent. Do not switch to foreground unless the person explicitly requested it.",
    )
    expect(commands()).toEqual(["snapshot", "click"])
  })

  test("keeps the refs of earlier readings, hands over only the map that a ref names, and refuses the rest before a start", async () => {
    const maps: (readonly string[])[] = []
    const { run, calls } = fakeProgram(() => [button("Save", "e1")], (command, { cwd }) => {
      const home = join(String(cwd), "snapshots")
      maps.push(readdirSync(home).map(id => readFileSync(join(home, id, "refmap.json"), "utf8")))
      return reply(command, { action: command, disposition: unverified })
    })
    const desktop = createDesktop(run, fakeHost())
    const look = () => act(desktop, { action: "snapshot", windowId, interactive: true })
    await look()
    await look()
    const click = { action: "click", ref: "@read1:e1" }
    expect((await act(desktop, click)).outcome).toBe("ok")
    expect(maps).toEqual([["refs of read1"]])

    const gone = "This ref is no longer kept. Nothing was sent. Read the window again and use the new ref."
    const started = calls.length
    expect(await act(createDesktop(run, fakeHost()), click)).toEqual({ outcome: "error", content: gone })
    expect(calls).toHaveLength(started)
    for (let reading = 0; reading < 32; reading++) await look()
    const read = calls.length
    expect(await act(desktop, click)).toEqual({ outcome: "error", content: gone })
    expect(calls).toHaveLength(read)
  })

  test("says that a window cannot be read after an action closed it", async () => {
    const closed = createDesktop(fakeProgram(n => n === 1 ? [button("Close", "e1")] : failure("snapshot", "WINDOW_NOT_FOUND", "No window with id w-42.")).run, fakeHost())
    await act(closed, { action: "snapshot", windowId })
    expect(text(await act(closed, { action: "click", ref: "@read1:e1" }))).toEndWith("\nThe window could not be read after that. WINDOW_NOT_FOUND: No window with id w-42.")
  })

  test("ends a wait with the change since the last reading, whether the text appeared or not", async () => {
    let end = failure("wait", "TIMEOUT", "Text (4 chars) did not match within 5000ms", refused, { kind: "wait_timeout" })
    const { run } = fakeProgram(n => [...steady, status(n === 1 ? "Loading" : "Loaded")], (_, { cwd }) => {
      writeFileUnder(String(cwd), "snapshots/wait1/refmap.json", "refs of wait1")
      return end
    })
    const desktop = createDesktop(run, fakeHost())
    await act(desktop, { action: "snapshot", windowId })
    const wait = { action: "wait", windowId, query: "Done" }
    const expired = await act(desktop, wait)
    expect(expired.outcome).toBe("error")
    expect(text(expired)).toStartWith('"Done" did not appear within 5000 ms.\nChanged in window w-42 "Doc":')
    end = reply("wait", { snapshot_id: "wait1", found: true, elapsed_ms: 1, text: "Done", role: "statictext", ref: "@wait1:e7" })
    expect(text(await act(desktop, wait))).toBe('Found: statictext "Done" @wait1:e7.\nThe text of window w-42 "Doc" did not change.')
    expect((await act(desktop, { action: "click", ref: "@wait1:e7" })).content).not.toContain("no longer kept")
  })

  test("names an open menu, an unread one, and the way out of a refused field or point", async () => {
    const clicked = async <Data>(data: Data) => {
      const desktop = createDesktop(fakeProgram(() => [button("File", "e1")], command => reply(command, { action: command, ...data })).run, fakeHost())
      await act(desktop, { action: "snapshot", windowId })
      return text(await act(desktop, { action: "click", ref: "@read1:e1" })).split("\n")[0]
    }
    expect(await clicked({ disposition: { delivery: "delivered_verified", retry: "unsafe" }, surfaces: [{ id: "w-9", type: "menu", title: "File", item_count: 5 }] })).toBe(
      'Done. The program confirmed the effect. Now open: menu w-9 "File" (5 items). Read it with snapshot and its surface before you act behind it.',
    )
    expect(await clicked({ disposition: unverified, details: { surfaces: "not_read" } })).toBe(
      "Sent. The program could not confirm the effect. It could not check for an open menu or dialog, so call surfaces.",
    )
    const desktop = createDesktop(fakeProgram(() => [button("Name", "e1")], command => failure(command, "ACTION_FAILED", "Post-action state does not match the requested change", unverified)).run, fakeHost())
    await act(desktop, { action: "snapshot", windowId })
    expect(text(await act(desktop, { action: "type", ref: "@read1:e1", text: "abc" }))).toContain(
      "It may have reached the app. This field may not accept typed text in the background. Use fill with its complete new text.",
    )
  })

  test("keeps qualified refs in a private directory for each process and removes it", async () => {
    const homes: string[] = []
    const previous = process.env.AGENT_DESKTOP_SESSION
    process.env.AGENT_DESKTOP_SESSION = "other-session"
    try {
      const { run, calls } = fakeProgram(() => [button("Name", "e1")], (command, { cwd }) => {
        homes.push(String(cwd))
        if (process.platform !== "win32") expect(statSync(String(cwd)).mode & 0o077).toBe(0)
        return reply(command, { action: command, disposition: unverified })
      })
      const desktop = createDesktop(run, fakeHost())
      await act(desktop, { action: "snapshot", windowId })
      await act(desktop, { action: "fill", ref: "@read1:e1", text: "private text" })
      const launch = calls[1]
      expect(launch?.command).toEqual([executable, "set-value", "@read1:e1", "--stdin"])
      expect(launch?.options?.stdin).toBe("private text")
      expect(launch?.options?.env?.AGENT_DESKTOP_SESSION).toBeUndefined()
      expect(launch?.options?.env?.AGENT_DESKTOP_HOME).toBe(homes[0])
      expect(calls.every(({ options }) => options?.cwd && !existsSync(options.cwd))).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.AGENT_DESKTOP_SESSION
      else process.env.AGENT_DESKTOP_SESSION = previous
    }
  })

  test("masks credentials after whitespace in readings, changes, matches and their saved recovery text", async () => {
    const projectRoot = temporaryDirectory("computer-output-")
    const marker = "ghp_" + "Z".repeat(32)
    const field = { role: "textfield", name: "Notes", value: `notes\n${marker}` }
    const { run } = fakeProgram(n => n === 1 ? [field] : [field, { ...field, name: "Copy" }], command => command === "find"
      ? reply(command, { total_matches: 1, truncated: false, matches: [{ ...field, path: [`window:file\t${marker}`], interactive: true }] })
      : reply(command, { action: command, disposition: unverified }))
    const desktop = createDesktop(run, fakeHost())
    for (const input of [{ action: "snapshot" }, { action: "find", query: "notes" }, { action: "press", key: "return" }]) {
      const result = await act(desktop, { ...input, windowId })
      expect(result.outcome).toBe("ok")
      const content = text(result)
      const limited = await limitOutput({ content, stateDir: projectStateDir(projectRoot), executionCwd: projectRoot, artifactScopeId: "test", maxBytes: 40 })
      if (!limited.fullContentPath) throw new Error("missing recovery text")
      for (const shown of [content, readFileSync(limited.fullContentPath, "utf8")]) {
        expect(shown).toContain(`notes\\n${SECRET_REPLACEMENT}`)
        expect(shown).not.toContain(marker)
      }
    }
  })

  test("lists only surfaces the host and the computer tool both support", async () => {
    const granted = { state: "granted" }
    const desktop = createDesktop(async () => reply("status", {
      platform: "macos", permissions: { accessibility: granted, automation: granted, screen_recording: granted },
      supported_surfaces: ["window", "sheet", "dock", "notification-center"],
    }))
    const result = await act(desktop, { action: "status" })
    expect(result.content).toContain('"supported_surfaces":["window","sheet"]')
  })

  test("explains host access without exposing the private state directory or promising control", async () => {
    const result = await act(createDesktop(async () => reply("status", {
      platform: "linux", session: { display: "none", routes: { capture: "unavailable" } }, state_root: "/private/root",
      permissions: { accessibility: { state: "granted" }, automation: { state: "not_required" }, screen_recording: { state: "unknown" } },
      supported_surfaces: [],
    })), { action: "status" })
    expect(result.outcome).toBe("ok")
    for (const value of ["granted", "unavailable", "AT-SPI", "graphical", "XAUTHORITY", "session bus", "restart"]) expect(result.content).toContain(value)
    expect(result.content).not.toContain("/private/root")
    expect(result.content).toContain('"supported_surfaces":[]')
    for (const details of [{ display_unavailable: "not_configured" }, { kind: "native_window_unproven" }]) {
      const code = "kind" in details ? "ACTION_NOT_SUPPORTED" : "PLATFORM_NOT_SUPPORTED"
      const unread = await act(createDesktop(async () => failure("snapshot", code, "Cannot identify window", refused, details)), { action: "snapshot", windowId })
      expect(unread.outcome).toBe("error")
      for (const value of [`${code}: Cannot identify window. `, "DISPLAY", "XAUTHORITY", "session bus", "restart"]) expect(unread.content).toContain(value)
      expect(unread.content).not.toContain("sent")
    }
  })

  test("leaves blocked shortcuts to the person instead of suggesting an unavailable override", async () => {
    const { run } = fakeProgram(() => [], () => failure("press", "POLICY_DENIED", "Key combo 'alt+tab' is blocked for safety; pass --force to override"))
    const result = await act(createDesktop(run, fakeHost()), { action: "press", windowId, key: "alt+tab" })
    expect(result).toEqual({ outcome: "error", content: "POLICY_DENIED: This shortcut is blocked. Nothing was sent. Leave it to the person." })
  })

  test("rejects incomplete, mismatched and contradictory replies without returning raw output", async () => {
    const ok = reply("click", { action: "click", disposition: unverified })
    for (const response of [
      ownedCommandResult("private raw output"), reply("click", { action: "click" }), reply("press", { action: "press", disposition: unverified }),
      reply("click", { action: "click", disposition: { delivery: "delivered_verified", retry: "safe" } }),
      { ...ok, stdoutTruncated: true as const }, { ...ok, timedOut: true }, { ...ok, exitCode: 1 },
    ]) {
      const { run } = fakeProgram(() => [button("Save", "e1")], () => ({ ...response, stderr: "private stderr" }))
      const desktop = createDesktop(run, fakeHost())
      await act(desktop, { action: "snapshot", windowId })
      const result = await act(desktop, { action: "click", ref: "@read1:e1" })
      expect(result.outcome).toBe("error")
      expect(text(result)).toContain("It may have reached the app.")
      expect(text(result)).not.toContain("private")
    }
  })

  test("ends an action that is interrupted at any step without publishing a late success", async () => {
    for (const step of ["click", "pause"]) {
      const controller = new AbortController()
      const { run, calls } = fakeProgram(() => [button("Save", "e1")], command => {
        if (step === "click") controller.abort()
        return reply(command, { action: command, disposition: unverified })
      })
      const desktop = createDesktop(run, { ...fakeHost(), sleep: async (_, signal) => {
        controller.abort()
        signal.throwIfAborted()
      } })
      await act(desktop, { action: "snapshot", windowId })
      const result = await act(desktop, { action: "click", ref: "@read1:e1" }, makeContext({ signal: controller.signal }))
      expect(result).toEqual({ outcome: "interrupted", content: "Computer use was interrupted. Delivery is unknown. Inspect the app before repeating the action." })
      expect(calls).toHaveLength(step === "click" ? 2 : 3)
      expect(calls.every(({ options }) => options?.cwd && !existsSync(options.cwd))).toBe(true)
    }
  })

  /** Serves `bytes` as the picture of the window, 1250 by 770 pixels, on a display with two pixels for each point. */
  const pictured = (bytes: Buffer, respond = (command: string) => reply(command, { action: command, disposition: unverified })) =>
    fakeProgram(() => [status("Canvas")], (command, { cwd }) => {
      if (command !== "screenshot") return respond(command)
      writeFileSync(join(String(cwd), "window.png"), bytes)
      return reply(command, { width: 1250, height: 770, format: "png", path: "window.png", scale_factor: 2 })
    })
  const noise = { type: "gaussian", mean: 128, sigma: 70 } as const

  test("fits a private PNG under the finalized image bound and names the captured window", async () => {
    const data = await sharp({ create: { width: 1250, height: 770, channels: 3, background: "black", noise } }).png().toBuffer()
    const { run, calls } = pictured(data)
    const result = await act(createDesktop(run, fakeHost()), { action: "screenshot", windowId })
    if (!Array.isArray(result.content)) throw new TypeError("missing screenshot parts")
    const image = result.content.find(part => part.type === "image")
    if (!image) throw new Error("missing image")
    expect(image.data.length).toBeLessThanOrEqual(900_000)
    const metadata = await sharp(Buffer.from(image.data, "base64")).metadata()
    expect(image.mediaType).toBe(`image/${metadata.format}`)
    expect(image.source).toBe(`window ${windowId}`)
    expect(text(result)).toBe(`Picture of window w-42, ${metadata.width}x${metadata.height} pixels. For clickPoint, give x and y in pixels of this picture.`)
    const home = calls[0]?.options?.cwd
    expect(home && !existsSync(home)).toBe(true)
  })

  test("clicks the point of the last picture in the window's own units and returns a new picture", async () => {
    // The window starts at column 100 and row 50 of the capture, inside a shadow that never reaches full opacity.
    const window = await sharp({ create: { width: 1050, height: 670, channels: 3, background: "#36c" } }).png().toBuffer()
    const shadowed = await sharp({ create: { width: 1250, height: 770, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.4 } } })
      .composite([{ input: window, left: 100, top: 50 }]).png().toBuffer()
    const opaque = await sharp({ create: { width: 1250, height: 770, channels: 3, background: "#36c" } }).png().toBuffer()
    for (const { platform, bytes, point } of [
      { platform: "darwin", bytes: shadowed, point: "100,25" },
      { platform: "win32", bytes: opaque, point: "300,100" },
      { platform: "linux", bytes: opaque, point: "300,100" },
    ] as const) {
      const { run, calls, commands } = pictured(bytes)
      const desktop = createDesktop(run, fakeHost(platform))
      const click = { action: "clickPoint", windowId, x: 300, y: 100 }
      expect(await act(desktop, click)).toEqual({
        outcome: "error", content: "Take a screenshot of this window first. x and y are pixels of that picture. Nothing was sent.",
      })
      expect(calls).toHaveLength(0)
      await act(desktop, { action: "screenshot", windowId })
      const result = await act(desktop, click)
      expect(calls.find(({ command }) => command[1] === "mouse-click")?.command.slice(2)).toEqual(["--window-id", windowId, `--window-xy=${point}`])
      expect(commands().at(-1)).toBe("screenshot")
      expect(Array.isArray(result.content) && result.content.some(part => part.type === "image")).toBe(true)
      expect(text(result)).toStartWith("Sent. The program could not confirm the effect.\n")
      expect(text(result)).toEndWith("\nPicture of window w-42, 1250x770 pixels. For clickPoint, give x and y in pixels of this picture.")
    }
  })

  test("converts a point of a picture that was made smaller, and explains a point outside the window", async () => {
    const wide = await sharp({ create: { width: 3136, height: 1000, channels: 3, background: "#36c" } }).png().toBuffer()
    const { run, calls } = fakeProgram(() => [], (command, { cwd }) => {
      if (command === "mouse-click") return failure(command, "INVALID_ARGS", "--window-xy must be inside the window frame")
      writeFileSync(join(String(cwd), "window.png"), wide)
      return reply(command, { width: 3136, height: 1000, format: "png", path: "window.png", scale_factor: 2 })
    })
    const desktop = createDesktop(run, fakeHost())
    expect(text(await act(desktop, { action: "screenshot", windowId }))).toContain("1568x500 pixels")
    const result = await act(desktop, { action: "clickPoint", windowId, x: 200, y: 50 })
    expect(calls.at(-1)?.command.at(-1)).toBe("--window-xy=200,50")
    expect(result).toEqual({
      outcome: "error",
      content: "INVALID_ARGS: --window-xy must be inside the window frame. Nothing was sent. The point is outside the window. Choose a point inside the window in your last picture.",
    })
  })

  test("does not pass corrupt image data into either output channel", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUg=="
    const result = await act(createDesktop(pictured(Buffer.from(data, "base64")).run, fakeHost()), { action: "screenshot", windowId })
    expect(result.outcome).toBe("error")
    expect(typeof result.content).toBe("string")
    expect(result.content).toContain("Cannot decode")
    expect(result.content).not.toContain(data)
  })

  test("answers the lists of apps, windows, surfaces and matches with one line for each entry", async () => {
    const entry = { pid: 7, app_name: "Editor", title: "Doc", id: windowId, is_focused: false, accessible: true }
    const match = { role: "button", ref_id: "@find1:e1", name: "Save", value: null, states: ["focused"], interactive: true, path: ["window:Doc", "group", "toolbar:Main"] }
    for (const [input, data, lines] of [
      [{ action: "windows" }, [
        { ...entry, is_focused: true, minimized: false, visible: true }, { ...entry, id: "w-43", minimized: true, visible: false, accessible: false },
      ], ['w-42 "Doc" of "Editor" (focused)', 'w-43 "Doc" of "Editor" (minimized, hidden, not accessible)']],
      [{ action: "windows" }, [], ["No window matches."]],
      [{ action: "apps" }, { complete: false, apps: [{ name: "Editor", pid: 7, presentation: "foreground" }, { name: "Helper", pid: 8 }] },
        ['"Editor" (foreground)', '"Helper"', "This list is not complete."]],
      [{ action: "apps" }, { apps: [] }, ["No app matches."]],
      [{ action: "surfaces", windowId }, { pid: 7, surfaces: [{ id: "w-9", type: "menu", title: "File", item_count: 5 }, { id: "w-10", type: "sheet", unclassified: ["popover"] }] },
        ['menu w-9 "File" (5 items)', "sheet w-10", "This list is not complete."]],
      [{ action: "surfaces", windowId }, { pid: 7, surfaces: [] }, ["No menu, sheet, popover or alert is open."]],
      [{ action: "find", windowId, name: "Save" }, { total_matches: 2, truncated: true, matches: [match, { ...match, ref_id: null, states: [], path: [] }] },
        ["2 matches", 'button "Save" @find1:e1 (focused) in window "Doc" > toolbar "Main"', 'button "Save"', "More matches exist. Narrow the search."]],
      [{ action: "find", windowId, role: "slider" }, { total_matches: 0, truncated: false, matches: [], roles_present: ["button", "link"] },
        ["No match.", "Roles in the window: button, link."]],
    ] as const) {
      const command = input.action === "find" ? "find" : `list-${input.action}`
      expect(await act(createDesktop(async () => reply(command, data)), input)).toEqual({ outcome: "ok", content: lines.join("\n") })
    }
  })
})
