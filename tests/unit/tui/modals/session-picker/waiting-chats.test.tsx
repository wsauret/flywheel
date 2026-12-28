/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, it } from "bun:test"
import { Show } from "solid-js"

import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider, useTheme } from "../../../../../src/tui/context/theme.js"
import { ProjectFactsPane } from "../../../../../src/tui/modals/session-picker/project-facts-pane.js"
import { askWaitingChats } from "../../../../../src/tui/modals/session-picker/waiting-chats.js"
import { fakeAccountProjects } from "../../../../helpers/account-projects.js"
import { feedProject } from "../../../../helpers/feed-projects.js"
import { testRender } from "../../../../helpers/tui-render.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

const waitingProject = (waiting: Partial<NonNullable<FeedProjectChats["waiting"]>> = {}) => feedProject("app", [], { waiting: { count: 3, since: Date.now() - 2 * 60 * 60_000, running: false, ...waiting } })
const words = (frame: string): string => frame.replaceAll(/[│╭╮╰╯─\s]+/g, " ")

/** The dialog that Enter on the row opens, at `width` columns. */
async function asked(project: FeedProjectChats, width = 100) {
  const dialog = createModalStack()
  const account = fakeAccountProjects()
  const toasts: string[] = []
  let theme: ReturnType<typeof useTheme>["theme"] | undefined
  function Top() {
    theme = useTheme().theme
    return <Show when={dialog.stack.at(-1)} keyed>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</Show>
  }
  askWaitingChats(project, { dialog, request: account.service.request, showToast: (toast) => { toasts.push((typeof toast === "function" ? toast() : toast)?.message ?? "") } })
  const render = await testRender(() => <ThemeProvider mode="dark"><Top /></ThemeProvider>, { width, height: 24 })
  renders.push(render)
  await render.flush()
  const span = (text: string) => render.captureSpans().lines.flatMap((line) => line.spans).find((item) => item.text.includes(text))
  return { dialog, account, toasts, span, theme: () => theme, frame: async () => { await render.flush(); return render.captureCharFrame() }, key: (name: string) => { dialog.input({ name }) } }
}

describe("the question about the chats that wait in a project's folder", () => {
  for (const width of [100, 44]) it(`names the risk and has Cancel in front at ${width} columns, and sends nothing for it`, async () => {
    const t = await asked(waitingProject(), width)
    const frame = words(await t.frame())
    expect(frame).toContain("Has the other Flywheel ended?")
    expect(frame).toContain("It opened the project 2 hours ago. If it still runs, both can destroy the sessions of this project.")
    expect(frame).toContain("It has ended. Join its sessions > Cancel")
    expect(frame).toContain("esc close")
    expect(t.span("> Cancel")?.bg.equals(t.theme()!.primary)).toBeTrue()
    expect(t.span("It has ended")?.fg.equals(t.theme()!.primary)).toBeTrue()
    t.key("return")
    await Bun.sleep(0)
    expect(t.dialog.stack).toHaveLength(0)
    expect(t.account.requests).toEqual([])
  })

  it("lets the chats join on a yes, once also for a second press, and says why it could not", async () => {
    const project = waitingProject()
    const t = await asked(project)
    t.key("up")
    t.key("return")
    t.key("return")
    expect(t.account.requests).toEqual([{ kind: "join-waiting", project: "app", since: project.waiting!.since }])
    expect(words(await t.frame())).toContain("Joining the sessions…")
    await t.account.answer({ kind: "refused", refusal: { kind: "unknown" } })
    expect(await t.frame()).toContain("app is no longer in the list.")
    t.key("return")
    await t.account.answer({ kind: "done", project: "app" })
    expect(t.dialog.stack).toHaveLength(0)
  })

  it("asks nobody while the other Flywheel is known to run, or once a person said that it ended", async () => {
    const running = await asked(waitingProject({ running: true }))
    const ended = await asked(waitingProject({ ended: true }))
    expect([running.dialog.stack.length, ended.dialog.stack.length]).toEqual([0, 0])
    expect(running.toasts[0]).toContain("uses them now")
    expect(ended.toasts[0]).toContain("An agent works in this project now")
  })
})

it.each([
  { state: "may have ended", waiting: {}, says: ["3 sessions wait in the project folder.", "Enter asks whether the other Flywheel has ended.", "Flywheel on another system, such as a container, may still use them."] },
  { state: "ended while an agent works", waiting: { ended: true, count: 1 }, says: ["1 session joins when the agents here end.", "they join it after that."] },
] as const)("the pane says why the chats wait when the other Flywheel $state", async ({ waiting, says }) => {
  const project = waitingProject(waiting)
  const render = await testRender(() => <ThemeProvider mode="dark"><ProjectFactsPane row={{ kind: "waiting", id: "waiting:app", project }} now={1} width={44} height={16} /></ThemeProvider>, { width: 44, height: 16 })
  renders.push(render)
  await render.flush()
  const frame = words(render.captureCharFrame())
  for (const text of says) expect(frame).toContain(text)
})
