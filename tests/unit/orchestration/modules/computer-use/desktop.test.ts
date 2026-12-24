import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sharp from "sharp"
import * as assets from "../../../../../src/infra/platform/native-assets.js"
import { writeFileUnder } from "../../../../../src/infra/platform/files/write-file-under.js"
import { SECRET_REPLACEMENT } from "../../../../../src/infra/redact-secrets.js"
import { limitOutput } from "../../../../../src/orchestration/agent-runtime/tools/results/truncation.js"
import { computerAction } from "../../../../../src/orchestration/modules/computer-use/actions.js"
import { createDesktop } from "../../../../../src/orchestration/modules/computer-use/desktop.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { makeContext } from "../../agent-runtime/tools/_fixtures.js"

const ref = "@sfjkbav04ectw:e1"
const disposition = { delivery: "delivered_unverified", retry: "unsafe" }
const target = ["--window-id", "w-1.4-org-a11y-atspi-accessible-3"]

function reply<Data>(command: string, data: Data) {
  return ownedCommandResult(JSON.stringify({ version: "2.7", ok: true, command, data }))
}

describe("desktop command boundary", () => {
  const temporaryDirectory = temporaryDirectories()
  const executable = "/scratch/automation/agent-desktop"
  let path: ReturnType<typeof spyOn<typeof assets, "agentDesktopPath">>
  beforeEach(() => {
    path = spyOn(assets, "agentDesktopPath").mockReturnValue(executable)
  })
  afterEach(() => {
    path.mockRestore()
  })

  test("keeps qualified refs private to the observing runner and cleans each command directory", async () => {
    const homes: string[] = []
    const seen: string[] = []
    const privateMap = "snapshots/sfjkbav04ectw/refmap.json"
    const previous = process.env.AGENT_DESKTOP_SESSION
    process.env.AGENT_DESKTOP_SESSION = "other-session"
    const { run, calls } = fakeOwnedCommandRunner(async (argv, options) => {
      const home = options?.env?.AGENT_DESKTOP_HOME
      if (!home) throw new Error("no private state root")
      homes.push(home)
      if (argv[1] === "snapshot") {
        if (process.platform !== "win32") expect(statSync(home).mode & 0o077).toBe(0)
        writeFileUnder(home, privateMap, "opaque ref map")
        return reply("snapshot", {
          app: "Fixture", window: { id: target[1], title: "Local Form" }, complete: false, truncated: true,
          ref_count: 1, snapshot_id: "sfjkbav04ectw", tree: { role: "window", subtree_truncated: true, children: [
            { role: "textfield", ref_id: ref, name: "Probe Field", value: "original", states: ["focused"], bounds: { x: 342, y: 311, width: 340, height: 34 } },
          ] },
        })
      }
      const file = join(home, privateMap)
      seen.push(existsSync(file) ? readFileSync(file, "utf8") : "absent")
      return reply("set-value", { action: "set-value", disposition: { delivery: "delivered_verified", retry: "unsafe" }, details: { verification_scope: "element_value", application_commit: "not_verified" } })
    })
    try {
      const desktop = createDesktop(run)
      expect(calls).toHaveLength(0)
      const snapshot = await desktop.execute({ argv: ["snapshot", ...target] }, makeContext())
      expect(snapshot.outcome).toBe("ok")
      for (const value of [ref, "Probe Field", "original", "focused", "342", "subtree_truncated", '"complete":false']) expect(snapshot.content).toContain(value)
      const fill = { argv: ["set-value", ref, "--stdin"], stdin: "private text" }
      const result = await desktop.execute(fill, makeContext())
      expect(result.content).toContain("element_value")
      expect(result.content).toContain("not_verified")
      await createDesktop(run).execute(fill, makeContext())
      expect(seen).toEqual(["opaque ref map", "absent"])
      const launch = calls[1]
      expect(launch?.command).toEqual([executable, ...fill.argv])
      expect(launch?.options?.stdin).toBe(fill.stdin)
      expect(launch?.options?.env?.AGENT_DESKTOP_SESSION).toBeUndefined()
      expect(homes.every(home => !existsSync(home))).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.AGENT_DESKTOP_SESSION
      else process.env.AGENT_DESKTOP_SESSION = previous
    }
  })

  test("masks credentials after whitespace in observations and their saved recovery text", async () => {
    const projectRoot = temporaryDirectory("computer-output-")
    const marker = "ghp_" + "Z".repeat(32)
    const field = { role: "textarea", value: `notes\n${marker}` }
    const desktop = createDesktop(async ([, command], options) => {
      if (command === "snapshot") {
        const home = options?.cwd
        if (!home) throw new Error("no private state root")
        writeFileUnder(home, "snapshots/s123/refmap.json", "{}")
        return reply(command, {
          app: "Editor", window: { id: target[1], title: `file\t${marker}` }, complete: true,
          ref_count: 0, snapshot_id: "s123", tree: { role: "window", children: [field] },
        })
      }
      return reply("find", { total_matches: 1, truncated: false, matches: [{ ...field, path: [], interactive: true }] })
    })
    for (const input of [{ action: "snapshot" }, { action: "find", query: "notes" }]) {
      const result = await desktop.execute(computerAction({ ...input, windowId: target[1] }), makeContext())
      expect(result.outcome).toBe("ok")
      const content = String(result.content)
      const limited = await limitOutput({ content, projectRoot, executionCwd: projectRoot, artifactScopeId: "test", maxBytes: 100 })
      if (!limited.fullContentPath) throw new Error("missing recovery text")
      for (const text of [content, readFileSync(limited.fullContentPath, "utf8")]) {
        expect(text).toContain(`notes\\n${SECRET_REPLACEMENT}`)
        expect(text).not.toContain(marker)
      }
    }
  })

  test("lists only surfaces the host and the computer tool both support", async () => {
    const granted = { state: "granted" }
    const desktop = createDesktop(async () => reply("status", {
      platform: "macos", permissions: { accessibility: granted, automation: granted, screen_recording: granted },
      supported_surfaces: ["window", "sheet", "dock", "notification-center"],
    }))
    const result = await desktop.execute({ argv: ["status"] }, makeContext())
    expect(result.content).toContain('"supported_surfaces":["window","sheet"]')
  })

  test("explains host access without exposing the private state directory or promising control", async () => {
    const result = await createDesktop(async () => reply("status", {
      platform: "linux", session: { display: "none", routes: { capture: "unavailable" } }, state_root: "/private/root",
      permissions: { accessibility: { state: "granted" }, automation: { state: "not_required" }, screen_recording: { state: "unknown" } },
      supported_surfaces: [],
    })).execute({ argv: ["status"] }, makeContext())
    expect(result.outcome).toBe("ok")
    for (const text of ["granted", "unavailable", "AT-SPI", "graphical", "XAUTHORITY", "session bus", "restart"]) expect(result.content).toContain(text)
    expect(result.content).not.toContain("/private/root")
    expect(result.content).toContain('"supported_surfaces":[]')
    for (const details of [{ display_unavailable: "not_configured" }, { kind: "native_window_unproven" }]) {
      const desktop = createDesktop(async () => ownedCommandResult(JSON.stringify({ version: "2.7", ok: false, command: "snapshot", error: {
        code: "kind" in details ? "ACTION_NOT_SUPPORTED" : "PLATFORM_NOT_SUPPORTED", message: "Cannot identify window",
        details, disposition: { delivery: "not_delivered", retry: "safe" },
      } }), 1))
      const failure = await desktop.execute({ argv: ["snapshot", ...target] }, makeContext())
      expect(failure.outcome).toBe("error")
      for (const text of ["Cannot identify window", "DISPLAY", "XAUTHORITY", "session bus", "restart"]) expect(failure.content).toContain(text)
    }
  })

  test("leaves blocked shortcuts to the person instead of suggesting an unavailable override", async () => {
    const desktop = createDesktop(async () => ownedCommandResult(JSON.stringify({ version: "2.7", command: "press", ok: false, error: {
      code: "POLICY_DENIED", message: "Key combo 'alt+tab' is blocked for safety; pass --force to override",
      disposition: { delivery: "not_delivered", retry: "safe" },
    } }), 1))
    const result = await desktop.execute(computerAction({ action: "press", windowId: "w-42", key: "alt+tab" }), makeContext())
    expect(result.outcome).toBe("error")
    for (const text of ["blocked", "person", "not_delivered", "retry: safe"]) expect(result.content).toContain(text)
    expect(result.content).not.toContain("--force")
    expect(result.content).not.toContain("foreground")
  })

  test("distinguishes delivery from effect and never retries uncertain input", async () => {
    let response = reply("click", { action: "click", disposition, effect: "not_observed" })
    const { run, calls } = fakeOwnedCommandRunner(async () => response)
    const desktop = createDesktop(run)
    const click = { argv: ["click", ref] }
    const delivered = await desktop.execute(click, makeContext())
    expect(delivered.outcome).toBe("ok")
    expect(delivered.content).toContain("delivered_unverified")
    expect(delivered.content).toContain("not_observed")
    expect(delivered.content).toContain("Inspect")
    response = ownedCommandResult(JSON.stringify({ version: "2.7", command: "click", ok: false, error: {
      code: "TIMEOUT", message: "Action timed out", disposition: { delivery: "delivery_uncertain", retry: "unsafe" },
    } }), 1)
    const failed = await desktop.execute(click, makeContext())
    expect(failed.outcome).toBe("error")
    expect(failed.content).toContain("delivery_uncertain")
    expect(failed.content).toContain("Inspect")
    expect(calls).toHaveLength(2)
  })

  test("rejects incomplete, mismatched and contradictory replies without returning raw output", async () => {
    const ok = reply("click", { action: "click", disposition })
    for (const response of [
      ownedCommandResult("private raw output"), reply("click", { action: "click" }), reply("press", { action: "press", disposition }),
      reply("click", { action: "click", disposition: { delivery: "delivered_verified", retry: "safe" } }),
      { ...ok, stdoutTruncated: true as const }, { ...ok, timedOut: true }, { ...ok, exitCode: 1 },
    ]) {
      const desktop = createDesktop(async () => ({ ...response, stderr: "private stderr" }))
      const result = await desktop.execute({ argv: ["click", ref] }, makeContext())
      expect(result.outcome).toBe("error")
      expect(result.content).toContain("unknown")
      expect(result.content).not.toContain("private")
    }
  })

  test("cancels an owned action, removes state, and does not publish the late success", async () => {
    const controller = new AbortController()
    let root: string | undefined
    const { run, calls } = fakeOwnedCommandRunner(async (_, options) => {
      root = options?.env?.AGENT_DESKTOP_HOME
      controller.abort()
      return reply("click", { action: "click", disposition })
    })
    const result = await createDesktop(run).execute({ argv: ["click", ref] }, makeContext({ signal: controller.signal }))
    expect(calls[0]?.options?.signal?.aborted).toBe(true)
    expect(result.outcome).toBe("interrupted")
    expect(result.content).toContain("Inspect")
    expect(root && !existsSync(root)).toBe(true)
  })

  async function capture(bytes: Buffer) {
    const { run, calls } = fakeOwnedCommandRunner(async (argv, options) => {
      const file = argv.at(-1)
      if (!options?.cwd || !file?.endsWith(".png")) throw new Error("missing private PNG destination")
      writeFileSync(join(options.cwd, file), bytes)
      return reply("screenshot", { width: 1250, height: 770, format: "png", path: file, scale_factor: 2 })
    })
    const result = await createDesktop(run).execute(computerAction({ action: "screenshot", windowId: target[1] }), makeContext())
    const home = calls[0]?.options?.cwd
    expect(home && !existsSync(home)).toBe(true)
    return result
  }

  test("fits a private PNG under the finalized image bound, names the captured window, and gives native coordinate context", async () => {
    const data = await sharp({ create: { width: 1250, height: 770, channels: 3, background: "black", noise: { type: "gaussian", mean: 128, sigma: 70 } } }).png().toBuffer()
    const result = await capture(data)
    if (!Array.isArray(result.content)) throw new TypeError("missing screenshot parts")
    const image = result.content.find(part => part.type === "image")
    const text = result.content.find(part => part.type === "text")?.text
    if (!image) throw new Error("missing image")
    expect(image.data.length).toBeLessThanOrEqual(900_000)
    const metadata = await sharp(Buffer.from(image.data, "base64")).metadata()
    expect(image.mediaType).toBe(`image/${metadata.format}`)
    expect(image.source).toBe(`window ${target[1]}`)
    for (const value of ["1250x770", `${metadata.width}x${metadata.height}`, "scale 2", "window"]) expect(text).toContain(value)
    expect(text).toContain("excluding shadows")
    expect(text).toContain("subtract")
    expect(text).not.toContain(data.toString("base64", 0, 36))
    expect(text).not.toContain(image.data.slice(0, 48))
  })

  test("does not pass corrupt image data into either output channel", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUg=="
    const result = await capture(Buffer.from(data, "base64"))
    expect(result.outcome).toBe("error")
    expect(typeof result.content).toBe("string")
    expect(result.content).toContain("Cannot decode")
    expect(result.content).not.toContain(data)
  })
})
