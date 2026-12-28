import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { runInNewContext } from "node:vm"
import { Redacted } from "effect"

import { RUNTIME_PROTOCOL_VERSION } from "../../../src/protocol/runtime-liveness.js"
import type { HostPhase } from "../runtime/host-lifecycle.js"
import { STILL_STARTING_AFTER_MS, statusPage, statusPageHtml, statusReading } from "./status-page.js"

const unavailable = (failure: Extract<HostPhase, { readonly kind: "unavailable" }>["failure"]) => ({ kind: "unavailable", failure }) as const
const actionsOf = (page: ReturnType<typeof statusPage>) => page.actions.map((action) => action.id)

describe("the panel while there is no client", () => {
  test("a released project points to the editor command", () => {
    const page = statusPage(unavailable({ kind: "start", failure: { kind: "startup_failed", error: "Released", refusal: { kind: "project-released" } } }))
    assert.match(page.body, /Flywheel: Reconnect/)
    assert.doesNotMatch(page.body, /project list/)
  })

  test("distinguishes a runtime update, an extension update and a failed install", () => {
    // An older runtime is updated in a terminal; an older extension is
    // updated in the editor, and installing Flywheel again fixes neither.
    assert.deepEqual(actionsOf(statusPage(unavailable({ kind: "start", failure: { kind: "protocol_unsupported", version: RUNTIME_PROTOCOL_VERSION - 1, required: RUNTIME_PROTOCOL_VERSION } }))), ["installGuide", "retry", "log"])
    assert.deepEqual(actionsOf(statusPage(unavailable({ kind: "start", failure: { kind: "protocol_unsupported", version: RUNTIME_PROTOCOL_VERSION + 1, required: RUNTIME_PROTOCOL_VERSION } }))), ["showExtension", "log"])
    const install = statusPage(unavailable({ kind: "install", failure: { kind: "fetch_failed", url: "https://install", detail: "offline" } }))
    assert.deepEqual(actionsOf(install), ["retry", "installGuide", "log"])
    assert.equal(install.body, "The installer could not be downloaded from https://install (offline).")
  })

  test("offers the relevant setting, escapes the path and explains automatic restart", () => {
    const executable = statusPage(unavailable({ kind: "resolve", failure: { kind: "setting_unusable", executable: "/nowhere", detail: "does not exist" } }))
    assert.deepEqual(actionsOf(executable), ["executableSetting", "log"])
    assert.match(executable.body, /starts on its own once the setting changes/)

    const missingProject = unavailable({ kind: "start", failure: { kind: "project_root_missing", projectRoot: "/<script>" } })
    const project = statusPage(missingProject)
    assert.deepEqual(statusReading(missingProject, undefined), { icon: "error", sentence: "Check the Flywheel project setting" })
    assert.equal(project.title, "Check the Flywheel project setting")
    assert.deepEqual(actionsOf(project), ["projectRootSetting", "log"])
    assert.match(project.body, /starts on its own once the setting changes/)
    const html = statusPageHtml(project, "n")
    assert.doesNotMatch(html, /\/<script>/)
    assert.match(html, /\/&lt;script&gt;/)
  })

  test("shows progress while installing but not while asking for a folder", () => {
    const installing = statusPage({ kind: "installing" })
    assert.match(statusPageHtml(installing, "n"), /role="progressbar"/)
    const missingFolder = unavailable({ kind: "no_folder" })
    const noFolder = statusPage(missingFolder)
    assert.deepEqual(statusReading(missingFolder, undefined), { icon: "circle-slash", sentence: "Open a folder to use Flywheel" })
    assert.deepEqual(actionsOf(noFolder), ["openFolder"])
    assert.doesNotMatch(statusPageHtml(noFolder, "n"), /progressbar/)
  })

  test("says what a long start waits for and how long, and keeps waiting", () => {
    const page = statusPage({ kind: "starting", label: "Starting account service", since: 1_000 })
    assert.equal(page.body, "Starting account service")
    assert.ok(page.waiting)
    assert.equal(statusPage({ kind: "starting", since: 1_000 }).body, "Waiting for Flywheel's background service to answer.")
    assert.deepEqual(actionsOf(page), ["log"], "nothing offers to cancel the start")
    const html = statusPageHtml(page, "n")
    assert.match(html, /id="waiting" hidden data-since="1000" data-after="15000"/)
    const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1]
    assert.ok(script)
    const waiting = {
      dataset: { since: String(page.waiting.since), after: String(STILL_STARTING_AFTER_MS), notice: page.waiting.notice },
      hidden: true,
      textContent: "",
    }
    let elapsed = 14_999
    let tick: (() => void) | undefined
    runInNewContext(script, {
      acquireVsCodeApi: () => ({}),
      document: { querySelectorAll: () => [], getElementById: (id: string) => id === "waiting" ? waiting : null },
      Date: { now: () => 1_000 + elapsed },
      setInterval: (callback: () => void) => { tick = callback },
    })
    assert.equal(waiting.hidden, true)
    assert.ok(tick)
    elapsed = 15_000
    tick()
    assert.equal(waiting.hidden, false)
    assert.equal(waiting.textContent, "Still starting after 15 seconds.")
    elapsed = 75_000
    tick()
    assert.equal(waiting.textContent, "Still starting after 1 minute 15 seconds.")
  })

  test("shows the cause once and leaves the retry instruction to the button", () => {
    const page = statusPage(unavailable({ kind: "start", failure: { kind: "startup_failed", error: "no disk" } }))
    assert.equal(page.title, "Flywheel could not start")
    assert.equal(page.body, "no disk")
    assert.deepEqual(actionsOf(page), ["retry", "log"])
    assert.equal(statusPage(unavailable({ kind: "start", failure: { kind: "exited", code: null, signal: "SIGTERM", stderr: "" } })).body, "Flywheel was stopped by signal SIGTERM.")
    assert.equal(statusPage(unavailable({ kind: "start", failure: { kind: "exited", code: 1, stderr: "Unknown serve option: ensure" } })).body, "Flywheel exited with code 1.\nUnknown serve option: ensure")
  })
})

describe("the status bar reading", () => {
  const ready: HostPhase = {
    kind: "ready",
    runtime: { executable: "/installed/flywheel", version: "0.0.12", source: "launcher" },
    started: { ok: true, target: { socketPath: "/s", projectRoot: "/p", credential: Redacted.make("t") }, service: { pid: 1, lane: "installed", version: "0.0.12", protocolVersion: RUNTIME_PROTOCOL_VERSION } },
  }

  test("shows the connected version or the service failure", () => {
    assert.deepEqual(statusReading(ready, { kind: "healthy" }), { icon: "zap", sentence: "Connected to Flywheel 0.0.12" })
    const faulted = statusReading(ready, { kind: "faulted", since: 1, cause: "the account service stopped" })
    assert.deepEqual(faulted, { icon: "error", sentence: "Flywheel's background service failed: the account service stopped" })
  })
})
