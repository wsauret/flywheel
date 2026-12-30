import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"
import { loadSemanticRowsFixture } from "../../test-support/rows/semantic-rows-loader-fixture.js"
import { pressKey } from "../../test-support/render-ownership-host-fixture.js"
import { projectNotificationsDomain, type ProjectNotificationEpisode } from "../../../../src/protocol/modules/project-notifications.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))],
  target: "bun",
  format: "esm",
  plugins: [{ name: "solid-ssr", setup(builder) { builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("ssr")) } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find(output => output.kind === "entry-point")
if (!javascript) throw new Error("SSR build produced no JavaScript entry point")
const { renderCount, renderNotifications, runNotificationAction }: typeof import("./sheet-fixture.js") = await importBuiltModule(javascript)

test("resolution keeps the notification article and current actions until dismissal", async () => {
  const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const episode: ProjectNotificationEpisode = { id: "episode", sourceId: "provider", title: "Reconnect", message: "Authentication required", severity: "alert", action: { kind: "open-auth" }, createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER }
  const initial = { modules: { project_notifications: [episode] } }
  const mounted = mountSemanticRows("notifications", initial)
  try {
    const article = mounted.elements().find(node => node.tag === "article")
    const dismiss = mounted.button("Dismiss")
    assert.ok(article && dismiss)
    assert.equal(article.properties["aria-label"], "alert")
    assert.doesNotMatch(mounted.text(), /alert/i)
    dismiss.focus()
    mounted.publish(structuredClone(initial))
    assert.ok(mounted.elements().includes(article))
    const current = { ...episode, title: "Current title", message: "Current detail", action: { kind: "open-settings" as const } }
    mounted.publish({ modules: { project_notifications: [current] } })
    const recovery = mounted.button("Open Settings")
    assert.ok(recovery)
    assert.equal(recovery.properties.class, "primary")
    const resolved = projectNotificationsDomain.view.patch({ kind: "project_notifications.resolved", sourceId: episode.sourceId, episodeId: episode.id, resolvedAt: 20 }, [current])
    assert.ok(resolved)
    mounted.publish({ modules: { project_notifications: [...resolved] } })
    assert.ok(mounted.elements().includes(article))
    assert.ok(mounted.elements().includes(dismiss))
    assert.equal(dismiss.ownerDocument.activeElement, dismiss)
    assert.deepEqual(article.properties.classList, { "notification-alert": false, "notification-resolved": true })
    assert.match(mounted.text(), /Current title.*Current detail.*Resolved/)
    assert.equal(mounted.button("Open Settings"), recovery)
    assert.equal(recovery.properties.class, "ghost-text")
    const action = recovery.properties.onClick
    assert.equal(typeof action, "function")
    if (typeof action === "function") action()
    assert.deepEqual(mounted.calls(), [["settings", undefined]])
    const click = dismiss.properties.onClick
    assert.equal(typeof click, "function")
    if (typeof click === "function") click()
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    assert.deepEqual(mounted.calls().at(-1), { type: "project_notifications.dismiss", sourceId: "provider", episodeId: "episode" })
    assert.deepEqual(mounted.reports(), [])
    const dismissed = projectNotificationsDomain.view.patch({ kind: "project_notifications.dismissed", sourceId: episode.sourceId, episodeId: episode.id, dismissedAt: 21 }, resolved)
    assert.ok(dismissed)
    mounted.publish({ modules: { project_notifications: [...dismissed] } })
    assert.ok(!mounted.elements().includes(article))
  } finally { mounted.dispose() }
})

test("a dismissed row hands its focus to the same action of a neighbour, whose next key only confirms it", async () => {
  const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const episode = (id: string): ProjectNotificationEpisode => ({ id, sourceId: "provider", title: id, message: id, severity: "alert", action: { kind: "open-auth" }, createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER })
  const [one, two, three] = [episode("one"), episode("two"), episode("three")]
  const publication = (...episodes: ProjectNotificationEpisode[]) => ({ modules: { project_notifications: episodes } })
  const mounted = mountSemanticRows("notifications", publication(one, two, three))
  try {
    const dismissals = mounted.elements().filter(node => node.tag === "button" && node.textContent === "Dismiss")
    const [first, second, third] = dismissals
    assert.ok(first && second && third)
    const { ownerDocument: page } = first
    second.focus()
    pressKey(second, "Enter")
    await mounted.settle()
    assert.equal(mounted.calls().length, 1)
    mounted.publish(publication(structuredClone(one), structuredClone(three)))
    await mounted.settle()
    assert.equal(page.activeElement, third, "the next row's Dismiss takes the focus")
    assert.ok("unconfirmed" in third.dataset, "a style can show that the next press only confirms")
    pressKey(third, "Enter", true)
    pressKey(third, "Enter")
    await mounted.settle()
    assert.equal(mounted.calls().length, 1, "a key aimed at the row that left acts on nothing")
    assert.ok(!("unconfirmed" in third.dataset), "the confirming key clears the mark")
    pressKey(third, "Enter")
    await mounted.settle()
    assert.deepEqual(mounted.calls().at(-1), { type: "project_notifications.dismiss", sourceId: "provider", episodeId: "three" })
    mounted.publish(publication(one))
    await mounted.settle()
    assert.equal(page.activeElement, first, "the last row hands its focus back up")
    first.click()
    await mounted.settle()
    assert.equal(mounted.calls().length, 2, "a pointer press also only confirms")
    assert.ok(!("unconfirmed" in first.dataset))
    first.click()
    await mounted.settle()
    assert.deepEqual(mounted.calls().at(-1), { type: "project_notifications.dismiss", sourceId: "provider", episodeId: "one" })
    mounted.publish(publication())
    await mounted.settle()
    assert.equal(page.activeElement?.properties["aria-label"], "Close", "an empty sheet keeps its keys")
  } finally { mounted.dispose() }
})

test("a stand-in whose row moves still only confirms the next key, and a person who leaves it ends that", async () => {
  const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const episode = (id: string): ProjectNotificationEpisode => ({ id, sourceId: "provider", title: id, message: id, severity: "alert", action: { kind: "open-auth" }, createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER })
  const [one, two, three, four] = [episode("one"), episode("two"), episode("three"), episode("four")]
  const publication = (...episodes: ProjectNotificationEpisode[]) => ({ modules: { project_notifications: episodes } })
  const mounted = mountSemanticRows("notifications", publication(one, two, three, four))
  try {
    const dismissals = () => mounted.elements().filter(node => node.tag === "button" && node.textContent === "Dismiss")
    const [first, second, third, fourth] = dismissals()
    assert.ok(first && second && third && fourth)
    const { ownerDocument: page } = first
    second.focus()
    mounted.publish(publication(one, three, four))
    await mounted.settle()
    assert.equal(page.activeElement, third)
    let losses = 0
    third.addEventListener("focusout", () => { losses++ })
    mounted.publish(publication(three, four, one))
    mounted.publish(publication(four, one, three))
    await mounted.settle()
    assert.deepEqual(dismissals(), [fourth, first, third])
    assert.ok(losses > 0, "the move took the focus of the stand-in")
    assert.equal(page.activeElement, third)
    assert.ok("unconfirmed" in third.dataset, "a move is not a choice of the person")
    pressKey(third, "Enter")
    await mounted.settle()
    assert.deepEqual(mounted.calls(), [], "the key was aimed at the row that left")
    assert.ok(!("unconfirmed" in third.dataset))
    mounted.publish(publication(four, one))
    await mounted.settle()
    assert.equal(page.activeElement, first)
    assert.ok("unconfirmed" in first.dataset)
    fourth.focus()
    await mounted.settle()
    assert.ok(!("unconfirmed" in first.dataset), "leaving the control ends the guard")
    first.focus()
    pressKey(first, "Enter")
    await mounted.settle()
    assert.deepEqual(mounted.calls(), [{ type: "project_notifications.dismiss", sourceId: "provider", episodeId: "one" }])
  } finally { mounted.dispose() }
})
test("the sheet distinguishes loading, empty, and a notice with only Dismiss", () => {
  const loading = renderNotifications(null)
  assert.match(loading, /aria-busy="true">Reading/)
  assert.doesNotMatch(loading, /No notifications/)
  assert.match(renderNotifications([]), /No notifications/)
  const notice = renderNotifications([{
    id: "notice", sourceId: "development:bug-report-triage", title: "Bug reports need triage",
    message: "1 bug report waits for triage. Run /bug-report-triage.", severity: "warning",
    createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
  }])
  assert.match(notice, /1 bug report waits for triage/)
  assert.match(notice, /Dismiss/)
  assert.doesNotMatch(notice, /class="primary"/)
})

test("provider auth notification opens the providers sheet at the provider", () => {
  assert.deepEqual(runNotificationAction({ kind: "open-auth-provider", providerId: "chatgpt" }), [
    ["providers", { kind: "focus-provider", providerId: "chatgpt" }],
  ])
})

test("targeted auth notification opens the exact paid-use review", () => {
  assert.deepEqual(runNotificationAction({
    kind: "open-auth", providerId: "chatgpt", accountCorrelationId: "account", envelopeId: "paid",
  }), [["providers", { kind: "review-paid-use", providerId: "chatgpt", accountCorrelationId: "account", envelopeId: "paid" }]])
})

test("generic auth notification opens the providers root", () => {
  assert.deepEqual(runNotificationAction({ kind: "open-auth" }), [["providers", undefined]])
})

test("a usage notification opens the client's usage surface", () => {
  assert.deepEqual(runNotificationAction({ kind: "open-usage" }), [["usage"]])
})

test("the count beside the search names unresolved visible episodes as alerts and is absent with none", () => {
  const episode = (id: string) => ({ id, sourceId: `source-${id}`, title: id, message: id, severity: "warning" as const, action: { kind: "open-settings" as const }, createdAt: 10, expiresAt: Number.MAX_SAFE_INTEGER })
  const text = (...episodes: Parameters<typeof renderCount>[0][number][]) => renderCount(episodes).replace(/<[^>]*>/g, "").trim()
  assert.equal(text(episode("one"), episode("two")), "2 Alerts")
  assert.equal(text(episode("open"), { ...episode("fixed"), resolvedAt: 11 }), "1 Alert")
  assert.equal(text(), "")
  assert.equal(text({ ...episode("gone"), dismissedAt: 11 }), "")
  assert.equal(text({ ...episode("fixed"), resolvedAt: 11 }), "")
})
