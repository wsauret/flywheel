import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"

import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../src/infra/owned-command.js"
import type { DaemonizingCommandOptions } from "../../../../src/infra/supervision/persistent/daemonizing-command.js"
import { copyNotice, createClipboard, type Clipboard, type CopyOutcome } from "../../../../src/tui/terminal/clipboard.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../helpers/owned-command-fake.js"

const NOTHING = ownedCommandResult()

/** The runner for a tool that leaves a process holding the text. It records each launch, and `answer` is its exit code. */
function daemonizing(answer: () => number | undefined = () => 0) {
  const calls: { readonly command: readonly string[]; readonly stdin: string | undefined }[] = []
  return { calls, run: async (command: readonly string[], { stdin }: DaemonizingCommandOptions) => { calls.push({ command, stdin }); return answer() } }
}

/** The clipboard of a host whose tools leave no process behind. */
const clipboardOf = (run: OwnedCommandRunner) => createClipboard(run, () => Promise.reject(new Error("no command may outlive Flywheel here")))

/** The clipboard reads the host platform and its installed tools directly, so a
 *  test states both instead of inheriting the machine it runs on. */
function onHost(platform: string, installed: readonly string[]): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true, writable: true })
  Bun.which = (name: string) => (installed.includes(name) ? `/usr/bin/${name}` : null)
}

const realPlatform = process.platform
const realWhich = Bun.which

interface CopyEnvironment { TMUX?: string | undefined; STY?: string | undefined; WAYLAND_DISPLAY?: string | undefined }

/** Replaces what a copy reads from the environment, so no test sees the terminal that runs it. */
function setCopyEnvironment({ TMUX, STY, WAYLAND_DISPLAY }: CopyEnvironment): void {
  delete process.env.TMUX
  delete process.env.STY
  delete process.env.WAYLAND_DISPLAY
  if (TMUX !== undefined) process.env.TMUX = TMUX
  if (STY !== undefined) process.env.STY = STY
  if (WAYLAND_DISPLAY !== undefined) process.env.WAYLAND_DISPLAY = WAYLAND_DISPLAY
}

const realEnvironment: CopyEnvironment = { TMUX: process.env.TMUX, STY: process.env.STY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY }

beforeEach(() => { setCopyEnvironment({}) })

afterEach(() => {
  setCopyEnvironment(realEnvironment)
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true, writable: true })
  Bun.which = realWhich
})

/** The path one AppleScript writes its image to. */
function scriptTarget(command: readonly string[]): string {
  const match = /POSIX file "([^"]+)"/.exec(command.at(-1) ?? "")
  if (!match?.[1]) throw new Error(`no image path in ${command.at(-1)}`)
  return match[1]
}

describe("copying text", () => {
  test("pipes text to pbcopy under a lease and waits for its container to settle", async () => {
    onHost("darwin", ["pbcopy"])
    const pending = Promise.withResolvers<OwnedCommandResult>()
    const runner = fakeOwnedCommandRunner(() => pending.promise)
    let copied = false

    const copy = clipboardOf(runner.run).copy("copied text").then(() => { copied = true })
    await Promise.resolve()
    expect(copied).toBe(false)

    pending.resolve(NOTHING)
    await copy
    expect(copied).toBe(true)
    expect(runner.calls).toHaveLength(1)
    expect(runner.calls[0]?.command).toEqual(["pbcopy"])
    expect(runner.calls[0]?.options?.stdin).toBe("copied text")
    expect(runner.calls[0]?.options?.timeoutMs).toBeGreaterThan(0)
  })

  test("keeps using one resolved tool", async () => {
    onHost("linux", ["xsel"])
    const daemon = daemonizing()
    const clipboard = createClipboard(fakeOwnedCommandRunner().run, daemon.run)

    expect(await clipboard.copy("first")).toBe("clipboard")
    expect(await clipboard.copy("second")).toBe("clipboard")

    expect(daemon.calls).toEqual(["first", "second"].map((stdin) => ({ command: ["xsel", "--clipboard", "--input"], stdin })))
  })
})

/** The bytes that one copy writes to a terminal, and what it answers. */
async function copyIn(env: CopyEnvironment, clipboard: () => Clipboard, text = "copied text", isTTY = true) {
  const wasTTY = process.stdout.isTTY
  let written = ""
  using _write = spyOn(process.stdout, "write").mockImplementation((chunk) => { written += String(chunk); return true })
  setCopyEnvironment(env)
  process.stdout.isTTY = isTTY
  try {
    return { outcome: await clipboard().copy(text), written }
  } finally {
    process.stdout.isTTY = wasTTY
  }
}

describe("the outcome of a copy (PI-INTERACTION-244)", () => {
  const TMUX = { TMUX: "/scratch/tmux,1,0" }
  const OSC52 = `\x1b]52;c;${Buffer.from("copied text").toString("base64")}\x07`
  const refusing = (...refused: string[]) => fakeOwnedCommandRunner((command) => Promise.resolve(ownedCommandResult("", refused.includes(command[0] ?? "") ? 1 : 0)))

  test("outside a multiplexer, a clipboard tool that took the text puts it on the clipboard", async () => {
    onHost("darwin", ["pbcopy", "tmux"])
    const runner = fakeOwnedCommandRunner()
    expect(await copyIn({}, () => clipboardOf(runner.run))).toEqual({ outcome: "clipboard", written: OSC52 })
    expect(runner.calls.map((call) => call.command[0])).toEqual(["pbcopy"])
  })

  test("without a tool that took the text, the terminal program was only asked", async () => {
    onHost("linux", [])
    expect(await copyIn({}, () => clipboardOf(refusing().run))).toEqual({ outcome: "requested", written: OSC52 })
    onHost("linux", ["xsel"])
    for (const refused of [daemonizing(() => 1), daemonizing(() => undefined)]) {
      expect(await copyIn({}, () => createClipboard(refusing().run, refused.run))).toEqual({ outcome: "requested", written: OSC52 })
    }
    expect(await copyIn({}, () => clipboardOf(refusing().run))).toEqual({ outcome: "requested", written: OSC52 })
  })

  // Each Linux tool leaves a process that holds the text, which an owned container would end with the tool.
  test("on Linux, no container holds the copy, and an X11 tool on Wayland is no proof of a copy", async () => {
    const owned = fakeOwnedCommandRunner(() => Promise.reject(new Error("a container would end the process that holds the text")))
    const daemon = daemonizing()
    const clipboard = () => createClipboard(owned.run, daemon.run)
    const wayland = { WAYLAND_DISPLAY: "wayland-1" }
    onHost("linux", ["wl-copy", "xclip", "xsel"])
    expect((await copyIn(wayland, clipboard)).outcome).toBe("clipboard")
    expect((await copyIn({}, clipboard)).outcome).toBe("clipboard")
    onHost("linux", ["xclip"])
    expect(await copyIn(wayland, clipboard)).toEqual({ outcome: "requested", written: OSC52 })
    const xclip = { command: ["xclip", "-selection", "clipboard"], stdin: "copied text" }
    expect(daemon.calls).toEqual([{ command: ["wl-copy", "--type", "text/plain"], stdin: "copied text" }, xclip, xclip])
    expect(owned.calls).toEqual([])
  })

  test("in tmux, the text goes to the tmux buffer on standard input and no escape sequence is written", async () => {
    onHost("linux", ["tmux"])
    const runner = fakeOwnedCommandRunner()
    expect(await copyIn(TMUX, () => clipboardOf(runner.run))).toEqual({ outcome: "tmux", written: "" })
    expect(runner.calls.map((call) => [call.command, call.options?.stdin])).toEqual([[["tmux", "load-buffer", "-w", "-"], "copied text"]])
  })

  test("in tmux with a clipboard tool, both take the text and the clipboard is named", async () => {
    onHost("darwin", ["pbcopy", "tmux"])
    const runner = fakeOwnedCommandRunner()
    expect((await copyIn(TMUX, () => clipboardOf(runner.run))).outcome).toBe("clipboard")
    expect(runner.calls.map((call) => call.command[0]).toSorted()).toEqual(["pbcopy", "tmux"])
    expect((await copyIn(TMUX, () => clipboardOf(refusing("pbcopy").run))).outcome).toBe("tmux")
  })

  test("a tmux that refuses the buffer passes the escape sequence to the terminal", async () => {
    onHost("linux", ["tmux"])
    expect(await copyIn(TMUX, () => clipboardOf(refusing("tmux").run))).toEqual({ outcome: "requested", written: `\x1bPtmux;\x1b${OSC52}\x1b\\` })
  })

  test("in GNU screen, the sequence arrives in control strings that fit its buffer", async () => {
    onHost("linux", ["tmux"])
    const text = "long text ".repeat(100)
    const { outcome, written } = await copyIn({ STY: "1.pts-0.host" }, () => clipboardOf(refusing().run), text)
    expect(outcome).toBe("requested")
    // eslint-disable-next-line no-control-regex -- the control strings under test
    const strings = [...written.matchAll(/\x1bP([^]*?)\x1b\\/g)]
    expect(strings.map(([whole]) => whole).join("")).toBe(written)
    expect(Math.max(...strings.map(([whole]) => whole.length))).toBeLessThanOrEqual(200)
    expect(strings.map(([, part]) => part).join("")).toBe(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`)
  })

  test("with no tool and no terminal, nothing was copied and nothing is launched", async () => {
    onHost("linux", [])
    const runner = fakeOwnedCommandRunner(() => Promise.reject(new Error("a host without a tool must not launch")))
    expect(await copyIn({}, () => clipboardOf(runner.run), "copied text", false)).toEqual({ outcome: "nothing", written: "" })
    expect(runner.calls).toEqual([])
  })

  test("each outcome has its own words, with and without the name of the copied thing", () => {
    const words = (outcome: CopyOutcome) => [copyNotice(outcome), copyNotice(outcome, "session ID")]
    expect(words("clipboard")).toEqual([{ message: "Copied to clipboard", variant: "info" }, { message: "Session ID copied to clipboard", variant: "info" }])
    expect(words("tmux")).toEqual([{ message: "Copied to the tmux buffer", variant: "info" }, { message: "Session ID copied to the tmux buffer", variant: "info" }])
    expect(words("requested")).toEqual([{ message: "Asked the terminal to copy the text", variant: "info" }, { message: "Asked the terminal to copy the session ID", variant: "info" }])
    expect(words("nothing")).toEqual([{ message: "Nothing was copied", variant: "warning" }, { message: "Nothing was copied", variant: "warning" }])
  })
})

describe("reading a clipboard image", () => {
  test("returns the bytes the mac tool wrote, and removes the temp file", async () => {
    onHost("darwin", ["osascript"])
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    const targets: string[] = []
    const runner = fakeOwnedCommandRunner(async (command) => {
      const path = scriptTarget(command)
      targets.push(path)
      await Bun.write(path, png)
      return NOTHING
    })

    const image = await clipboardOf(runner.run).readImage()

    expect(image).toEqual({ mediaType: "image/png", data: Buffer.from(png).toString("base64") })
    expect(targets).toHaveLength(1)
    expect(existsSync(targets[0] ?? "")).toBe(false)
  })

  test("removes the temp file of every format it tried when the clipboard holds no image", async () => {
    onHost("darwin", ["osascript"])
    const targets: string[] = []
    const runner = fakeOwnedCommandRunner((command) => {
      targets.push(scriptTarget(command))
      return Promise.resolve(ownedCommandResult("", 1))
    })

    const image = await clipboardOf(runner.run).readImage()

    expect(image).toBeNull()
    expect(targets.length).toBeGreaterThan(1)
    expect(targets.filter((path) => existsSync(path))).toEqual([])
  })

  test("reads the raw output bytes on linux rather than a text view of them", async () => {
    onHost("linux", ["xclip"])
    // Not valid UTF-8: decoding these to text and back would corrupt the image.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x80, 0x81])
    const runner = fakeOwnedCommandRunner((command) =>
      Promise.resolve(command.includes("image/jpeg") ? ownedCommandResult(jpeg) : NOTHING))

    const image = await clipboardOf(runner.run).readImage()

    expect(image).toEqual({ mediaType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") })
  })

  test("reports no image without launching anything when the platform has no tool", async () => {
    onHost("linux", [])
    const runner = fakeOwnedCommandRunner(() => Promise.reject(new Error("a host without a tool must not launch")))

    expect(await clipboardOf(runner.run).readImage()).toBeNull()
    expect(runner.calls).toEqual([])
  })
})
