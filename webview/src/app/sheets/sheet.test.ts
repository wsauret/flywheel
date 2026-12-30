import assert from "node:assert/strict"
import { test } from "node:test"

import type { DoctorSection } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { commandCatalogs } from "../../../../tests/helpers/command-catalog.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { pressKey } from "../../test-support/render-ownership-host-fixture.js"
import { settle } from "../../test-support/session-connection-fixture.js"

const { mountAppReadiness }: typeof import("../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })

for (const sheet of ["sessions", "commands", "theme", "settings"] as const) {
  test(`${sheet} opens with search outside the scrolling results`, async () => {
    // The phone has a separate Sessions screen, not a sheet.
    const phone = sheet !== "sessions"
    const mounted = mountAppReadiness({ phone, chat: true, sessionCount: 30, ...commandCatalogs()[0] })
    try {
      await settle()
      mounted.command(sheet === "theme" ? { type: "openSurface", surface: sheet } : { type: "openSheet", sheet })
      const search = mounted.elements().find(node => node.properties.class === "sheet-search")
      assert.ok(search)
      const dialog = search.closest(".sheet")
      const focus = search.ownerDocument.activeElement
      assert.ok(dialog && focus && dialog.contains(focus))
      if (phone) assert.notEqual(focus.tag, "input")
      assert.ok(!search.closest(".sheet-body"), "revealing a list or selected row must not scroll search away")
      const input = search.properties.onInput
      assert.ok(typeof input === "function")
      const before = mounted.textOf(dialog)
      search.focus()
      input({ currentTarget: { value: "no matching entry" } })
      assert.notEqual(mounted.textOf(dialog), before)
      assert.ok(search.isConnected && search.ownerDocument.activeElement === search)
    } finally { mounted.dispose() }
  })
}

for (const phone of [false, true]) test(`Settings starts in its search field only with a fine pointer (${phone ? "phone" : "desktop"})`, async () => {
  const mounted = mountAppReadiness({ phone, chat: true })
  try {
    await settle()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const search = mounted.elements().find(node => node.properties.class === "sheet-search")
    assert.equal(search?.ownerDocument.activeElement === search, !phone)
  } finally { mounted.dispose() }
})

test("a width change leaves the input with the sheet over Settings, and Back returns to the row that opened it", async () => {
  const mounted = mountAppReadiness({ chat: true })
  try {
    await settle()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const click = (label: string) => {
      const button = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith(label))
      assert.ok(button && typeof button.properties.onClick === "function", label)
      button.focus()
      button.properties.onClick()
      return button
    }
    click("Agents & workflows")
    const opener = click("Built-in instructions")
    const inert = () => mounted.elements().filter(node => String(node.properties.class).split(" ").includes("sheet-scrim")).map(node => node.inert)
    assert.deepEqual(inert(), [true, false])
    mounted.layout()
    assert.deepEqual(inert(), [true, false])
    click("Back to Settings")
    assert.deepEqual(inert(), [false])
    assert.ok(opener.ownerDocument.activeElement === opener)
  } finally { mounted.dispose() }
})

test("a row that leaves under its confirmation hands the returning focus to its neighbour, which waits for a second key", async () => {
  const mounted = mountAppReadiness({ chat: true, moduleIds: ["remote"] })
  try {
    const remote = (...ids: string[]) => mounted.views({ remote: { relayUrl: "", connection: "connected", attachedClients: 1, pairing: null, lastError: null, pushPublicKey: null, projects: [],
      devices: ids.map(id => ({ id, label: id, pairedAt: 0, notifies: true, attached: false })) } })
    remote("phone", "tablet")
    await settle()
    mounted.command({ type: "openSurface", surface: "remote" })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    const button = (label: string) => mounted.elements().filter(node => node.tag === "button" && mounted.textOf(node) === label)
    const dialogs = () => mounted.elements().filter(node => node.properties.role === "dialog" || node.properties.role === "alertdialog")
    const [leaving, neighbour] = button("Unpair")
    assert.ok(leaving && neighbour)
    leaving.focus()
    leaving.click()
    assert.equal(dialogs().length, 2)
    remote("tablet")
    await new Promise(resolve => { setTimeout(resolve, 20) })
    assert.ok(!leaving.isConnected)
    button("Cancel")[0]?.click()
    await settle()
    assert.equal(dialogs().length, 1)
    assert.equal(neighbour.ownerDocument.activeElement, neighbour)
    pressKey(neighbour, "Enter")
    assert.equal(dialogs().length, 1, "the person has not seen that the focus names another device")
    await new Promise(resolve => { setTimeout(resolve, 1) })
    pressKey(neighbour, "Enter")
    assert.equal(dialogs().length, 2)
  } finally { mounted.dispose() }
})

test("Doctor stays open on the phone through a slow read, a disconnect and a retry, and ignores a late answer after close", async () => {
  const reads: PromiseWithResolvers<readonly DoctorSection[]>[] = []
  const connection = fakeRuntimeConnection({ queries: { doctorReport: () => {
    const read = Promise.withResolvers<readonly DoctorSection[]>()
    reads.push(read)
    return read.promise
  } } })
  const mounted = mountAppReadiness({ phone: true, chat: true, connection })
  try {
    await settle()
    mounted.command({ type: "openSurface", surface: "doctor" })
    const button = mounted.elements().find(node => node.properties.class === "ghost-text doctor-check")
    assert.ok(button && typeof button.properties.onClick === "function")
    const sheet = button.closest(".sheet")
    assert.ok(sheet)
    const text = () => mounted.textOf(sheet)
    assert.match(text(), /Checking…/)
    button.properties.onClick()
    assert.equal(reads.length, 1)
    reads[0]!.reject(new Error("socket closed"))
    await settle()
    assert.match(text(), /connection to Flywheel dropped/)
    button.properties.onClick()
    assert.match(text(), /Checking…/)
    const path = "~/" + "folder/".repeat(24) + "engine"
    const problem = { title: "Skills", attention: true, findings: ["Run `flywheel skills doctor`."], details: [path] }
    reads[1]!.resolve([problem, { title: "Logins", attention: false, findings: [], details: [] }])
    await settle()
    assert.match(text(), /Skills.*Needs attention.*Run flywheel skills doctor.*Logins.*Nothing to report\./s)
    assert.ok(text().includes(path))
    assert.ok(mounted.elements().some(node => node.tag === "code" && mounted.textOf(node) === "flywheel skills doctor"))
    const section = mounted.elements().find(node => node.tag === "section" && mounted.textOf(node).startsWith("Skills"))
    assert.ok(section)
    button.properties.onClick()
    assert.equal(mounted.textOf(button), "Checking…")
    assert.ok(section.isConnected)
    reads[2]!.resolve([{ ...problem, attention: false, findings: ["Repaired."] }])
    await settle()
    assert.equal(mounted.textOf(button), "Check again")
    assert.ok(button.isConnected && section.isConnected)
    assert.match(text(), /Repaired\./)
    assert.doesNotMatch(text(), /Needs attention/)
    button.properties.onClick()
    reads[3]!.reject(new Error("Check timed out"))
    await settle()
    assert.match(text(), /Check timed out/)
    assert.ok(section.isConnected)
    assert.match(text(), /Repaired\./)
    button.properties.onClick()
    reads[4]!.resolve([])
    await settle()
    assert.match(text(), /No enabled module has a health check\./)
    button.properties.onClick()
    const close = mounted.elements().find(node => node.properties["aria-label"] === "Close" && sheet.contains(node))
    assert.ok(close && typeof close.properties.onClick === "function")
    close.properties.onClick()
    reads[5]!.resolve([problem])
    await settle()
    assert.ok(!sheet.isConnected)
    assert.ok(!mounted.elements().some(node => node.tag === "code" && mounted.textOf(node) === "flywheel skills doctor"))
  } finally { mounted.dispose() }
})

test("Doctor keeps the empty line of a section through an equal report and replaces it with a new finding", async () => {
  let findings: string[] = []
  const connection = fakeRuntimeConnection({ queries: { doctorReport: async () => [{ title: "Logins", attention: false, findings, details: [] }] } })
  const mounted = mountAppReadiness({ chat: true, connection })
  try {
    await settle()
    mounted.command({ type: "openSurface", surface: "doctor" })
    await settle()
    const empty = () => mounted.elements().find(node => node.tag === "div" && mounted.textOf(node) === "Nothing to report.")
    const again = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === "Check again")
    const line = empty()
    assert.ok(line && again)
    again.click()
    assert.equal(mounted.textOf(again), "Checking…")
    await settle()
    assert.equal(mounted.textOf(again), "Check again")
    assert.ok(empty() === line, "an equal report must not replace the line")
    findings = ["Sign in again."]
    again.click()
    await settle()
    assert.equal(empty(), undefined)
    assert.ok(mounted.elements().some(node => node.tag === "div" && mounted.textOf(node) === "Sign in again."))
  } finally { mounted.dispose() }
})

test("Doctor keeps a failure and the report under it in place until the next check answers", async () => {
  const reads: PromiseWithResolvers<readonly DoctorSection[]>[] = []
  const connection = fakeRuntimeConnection({ queries: { doctorReport: () => {
    const read = Promise.withResolvers<readonly DoctorSection[]>()
    reads.push(read)
    return read.promise
  } } })
  const mounted = mountAppReadiness({ chat: true, connection })
  try {
    await settle()
    mounted.command({ type: "openSurface", surface: "doctor" })
    reads[0]!.resolve([{ title: "Logins", attention: false, findings: [], details: [] }])
    await settle()
    const again = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === "Check again")
    const section = mounted.elements().find(node => node.properties.class === "doctor-section")
    assert.ok(again && section)
    const above = () => section.parentNode?.children.slice(0, section.parentNode.children.indexOf(section)).map(mounted.textOf).join("")
    again.click()
    reads[1]!.reject(new Error("Check timed out"))
    await settle()
    const failure = () => mounted.elements().findLast(node => node.tag !== undefined && /Check timed out/.test(mounted.textOf(node)))
    const line = failure()
    assert.ok(line)
    assert.equal(above(), "", "a failure takes no room above the report")
    again.click()
    assert.equal(failure(), line)
    assert.ok(section.isConnected)
    reads[2]!.resolve([{ title: "Logins", attention: false, findings: [], details: [] }])
    await settle()
    assert.equal(failure(), undefined)
    assert.ok(section.isConnected)
  } finally { mounted.dispose() }
})
