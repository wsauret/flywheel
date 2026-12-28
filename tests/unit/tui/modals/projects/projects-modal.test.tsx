/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, it } from "bun:test"
import type { RGBA } from "@opentui/core"

import type { AccountProjectRow } from "../../../../../src/protocol/rpc/account-projects.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider, useTheme } from "../../../../../src/tui/context/theme.js"
import type { TuiTheme } from "../../../../../src/tui/context/theme/tui-theme.js"
import { useProjectsModal } from "../../../../../src/tui/hooks/overlays/modals/projects/use-projects-modal.js"
import type { ProjectsModalHook } from "../../../../../src/tui/hooks/overlays/modals/projects/use-projects-modal-types.js"
import { ProjectsModal } from "../../../../../src/tui/modals/projects/projects-modal.js"
import { fakeAccountProjects, projectRow } from "../../../../helpers/account-projects.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { pressCtrl } from "../../hooks/_session-modal-fixtures.js"

const DAY = 86_400_000
const NOW = 400 * DAY
const GIB = 1024 ** 3
const extractor = projectRow("document-extractor", { lastUsedAt: NOW - 2 * DAY, measured: { chats: 6, bytes: 11 * GIB } })
const ROWS: readonly AccountProjectRow[] = [
  extractor,
  projectRow("flywheel", { lastUsedAt: NOW - 3 * DAY, state: { kind: "open" }, measured: { chats: 1204, bytes: 52.4 * GIB } }),
  projectRow("relay", { lastUsedAt: NOW - 4 * DAY, state: { kind: "held", by: "dev" } }),
  projectRow("app", { lastUsedAt: NOW - 5 * DAY, measured: { chats: 2 }, data: { directory: "/home/me/work/app/.flywheel", moved: false, keepsFolder: true } }),
  projectRow("app-2", { label: "app", root: "/mnt/disk/app", lastUsedAt: NOW - 40 * DAY, unlisted: true, data: { directory: "/mnt/disk/app/.flywheel", moved: false, stays: { reason: "another-disk", settingsMoved: true } }, waiting: { count: 3, since: 1, running: false } }),
  projectRow("old-site", { lastUsedAt: NOW - 90 * DAY, folderGone: true, measured: { chats: 1, bytes: 340 * 1024 } }),
]

const rendered: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const view of rendered.splice(0)) view.renderer.destroy() })

/** `rows` are the projects that the service names at once, or none when it named none yet. */
async function open(size: { readonly width: number; readonly height: number }, rows: readonly AccountProjectRow[] | null = ROWS) {
  const account = fakeAccountProjects()
  const modals = createModalStack()
  let mounted: { readonly view: ProjectsModalHook; readonly theme: TuiTheme } | undefined
  function View() {
    const view = useProjectsModal({ modal: modals, renderModal: () => "projects", now: () => NOW, projects: account.service, accountHome: "/home/me", newChat: async () => {}, showToast: () => {} })
    mounted = { view, theme: useTheme().theme }
    view.openProjectsModal()
    return <ProjectsModal view={view} />
  }
  const screen = await testRender(() => <ThemeProvider mode="dark"><View /></ThemeProvider>, size)
  rendered.push(screen)
  if (rows) account.list(...rows)
  await screen.flush()
  if (mounted === undefined) throw new Error("the view did not mount")
  const { view, theme } = mounted
  const frame = () => screen.captureCharFrame()
  const lines = () => frame().trimEnd().split("\n")
  const act = async (run: () => void): Promise<void> => { run(); await screen.flush() }
  return {
    ...account, view, theme, frame, lines, act,
    press: (name: string) => act(() => { modals.input({ name }) }),
    ctrl: (letter: string) => act(() => pressCtrl(modals, letter)),
    type: (text: string) => act(() => modals.paste(text)),
    line: (text: string) => lines().find((line) => line.includes(text)) ?? "",
    /** The words of the pane beside or below the list, without its borders and line breaks. */
    pane: () => {
      const all = lines()
      const top = all.findIndex((line, y) => y > 0 && /[╭─]/.test(line))
      const left = Math.max(1, all[top]?.indexOf("╭") ?? 0)
      const bottom = all.findIndex((line, y) => y > top && line[left] === "╰")
      const text = all.slice(top, bottom < 0 ? undefined : bottom).map((line) => line.slice(left)).join(" ")
      // A name that breaks at its hyphen reads as one word again.
      return text.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ").replaceAll("- ", "-")
    },
    /** The span that holds `text` first. */
    span: (text: string) => screen.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text)),
    click: async (text: string) => {
      const y = lines().findLastIndex((line) => line.includes(text))
      await screen.mockMouse.click((lines()[y] ?? "").indexOf(text) + 1, y)
      await screen.flush()
    },
  }
}

const WIDE = { width: 120, height: 36 }
const NARROW = { width: 60, height: 24 }
const same = (color: RGBA | undefined, expected: RGBA) => expect(color?.equals(expected)).toBe(true)

describe.each([{ name: "wide", size: WIDE }, { name: "narrow", size: NARROW }])("the Projects view of a $name terminal", ({ size }) => {
  it("stays inside the screen in every step, with every key whole", async () => {
    const t = await open(size)
    const whole = () => {
      expect(t.lines().at(-1)?.trim()).toMatch(/^╰─+╯$/)
      expect(t.lines().length).toBeLessThanOrEqual(size.height)
    }
    const listed = () => t.lines().filter((line) => / (?:[\d.]+ .iB|[·?]) +\d+(?:d|mo) /.test(line)).length
    whole()
    const short = size === NARROW
    for (const hint of ["enter " + (short ? "new session" : "start a session"), "ctrl+r " + (short ? "another folder" : "give it another folder"), "ctrl+d " + (short ? "delete data" : "delete its data"), "esc close"]) expect(t.frame()).toContain(hint)
    const rows = listed()
    expect(rows).toBeGreaterThanOrEqual(3)
    await t.ctrl("d")
    whole()
    expect(t.pane()).toContain("Delete all Flywheel data of document-extractor?")
    expect(t.pane()).toContain("6 sessions, 11.0 GiB, its memory, and its settings. The files of the project stay. This cannot be undone.")
    expect(t.frame()).toContain("←→ choose · enter select · esc back")
    // An act below the list takes the lines of the list, which comes back after it.
    expect(listed()).toBe(short ? 0 : rows)
    await t.press("escape")
    expect(listed()).toBe(rows)
    await t.ctrl("r")
    await t.type("code")
    await t.press("return")
    whole()
    expect(t.pane()).toContain("Type the whole path of the folder, such as ~/code/app.")
    expect(t.frame()).toContain("enter continue · esc back")
    expect(listed()).toBe(short ? 0 : rows)
  })

  it("focuses Cancel, colors the answer that Enter gives, and takes a click", async () => {
    const t = await open(size)
    await t.ctrl("d")
    same(t.span("> Cancel")?.bg, t.theme.primary)
    same(t.span("Delete data")?.bg, t.theme.backgroundElement)
    await t.press("right")
    expect(t.frame()).not.toContain("> Cancel")
    same(t.span("> Delete data")?.bg, t.theme.primary)
    expect(t.requests).toEqual([])
    await t.click("Delete data")
    expect(t.requests).toEqual([{ kind: "delete", project: "document-extractor" }])
    expect(t.line("document-ext")).toContain("deleting…")
    expect(t.frame()).not.toContain("Cancel")
  })

  it("gives the whole reason why the data stays in the project folder", async () => {
    const t = await open(size)
    await t.act(() => t.view.selectRow(4))
    expect(t.pane()).toContain("Folder: /mnt/disk/app")
    expect(t.pane()).toContain("Data: /mnt/disk/app/.flywheel")
    expect(t.pane()).toContain("The data stays in the project folder, because that folder is on another disk. Its settings and prompt history are in the Flywheel folder.")
  })
})

describe.each([{ width: 80, height: 20 }, { width: 80, height: 18 }, { width: 60, height: 18 }])("an act in a terminal of $width by $height", (size) => {
  it("shows the whole question before a deletion, and the refusal of a folder", async () => {
    const t = await open(size, [{ ...extractor, measured: {} }, ...ROWS.slice(1)])
    await t.ctrl("d")
    expect(t.pane()).toContain("Delete all Flywheel data of document-extractor?")
    expect(t.pane()).toContain("Its sessions, its memory, and its settings. The number of sessions and the size cannot be read. The files of the project stay. This cannot be undone.")
    expect(t.frame()).toContain("> Cancel")
    expect(t.frame()).toContain("Delete data")
    await t.press("escape")
    await t.ctrl("r")
    await t.type("/home/me/new")
    await t.press("return")
    await t.answer({ kind: "refused", refusal: { kind: "folder-is-flywheel" } })
    await t.act(() => {})
    expect(t.frame()).toContain("/home/me/new")
    expect(t.pane()).toContain("That folder belongs to Flywheel. Choose the folder of the project.")
  })
})

describe("the rows of the Projects view", () => {
  it("shows the numbers, the last use, and the state of each project, and moves nothing when a number arrives", async () => {
    const t = await open(WIDE)
    const rowOf = (text: string) => t.lines().map((line) => line.slice(3, 68).trimEnd()).find((row) => row.includes(text)) ?? ""
    expect(rowOf("> document-extractor")).toMatch(/^> document-extractor +6 +11\.0 GiB +2d$/)
    expect(rowOf("flywheel")).toMatch(/^ {2}flywheel {2}open +1204 +52\.4 GiB +3d$/)
    expect(rowOf("relay")).toMatch(/^ {2}relay {2}in use +· +· +4d$/)
    // A number that cannot be read is not one that is still to come.
    expect(rowOf("…/work/app")).toMatch(/^ {2}app {2}…\/work\/app +2 +\? +5d$/)
    expect(rowOf("…/disk/app")).toMatch(/^ {2}app {2}…\/disk\/app +· +· +1mo$/)
    expect(rowOf("old-site")).toMatch(/^ {2}old-site {2}folder gone +1 +340\.0 KiB +3mo$/)
    same(t.span("document-extractor")?.fg, t.theme.selectedListItemText)
    same(t.span("folder gone")?.fg, t.theme.warning)
    same(t.span("in use")?.fg, t.theme.warning)
    same(t.span("  open")?.fg, t.theme.success)
    const before = t.lines()
    await t.act(() => t.send({ kind: "project", project: { ...ROWS[2]!, measured: { chats: 7, bytes: 5 * GIB } } }))
    expect(rowOf("relay")).toMatch(/^ {2}relay {2}in use +7 +5\.0 GiB +4d$/)
    expect(t.lines().map((line) => line.length)).toEqual(before.map((line) => line.length))
    expect(rowOf("relay").indexOf("in use")).toBe(before.find((line) => line.includes("relay"))!.slice(3).indexOf("in use"))
  })

  it("keeps the state and the size of a project whose name is too long, and names the path where only one of both fits", async () => {
    const t = await open(NARROW, [
      projectRow("a", { label: "a-very-long-project-name-that-goes-on", folderGone: true, lastUsedAt: NOW, measured: { chats: 1, bytes: 1023.9 * 1024 ** 2 } }),
      projectRow("b", { label: "service", root: "/home/me/work/one/service", folderGone: true }),
      projectRow("c", { label: "service", root: "/home/me/work/two/service" }),
    ])
    expect(t.line("a-very")).toMatch(/a-very[^ ]*…[^ ]* {2}folder gone +1 1023\.9 MiB +1m/)
    expect(t.line("one/service")).toMatch(/ {2}…\/one\/service {2}folder gone /)
    expect(t.line("two/service")).toMatch(/ {2}service {2}…\/two\/service /)
  })

  it("says that it reads the projects until all are named, and that a search or a machine has none", async () => {
    const t = await open(WIDE, null)
    expect(t.frame()).toContain("Reading the projects…")
    expect(t.frame()).toContain("Type to search · esc close")
    await t.act(() => t.list())
    expect(t.frame()).toContain("No projects yet")
    await t.act(() => t.list(extractor))
    await t.type("zebra")
    expect(t.frame()).toContain("No results found")
    expect(t.frame()).not.toContain("Reading the projects…")
  })
})

describe("the facts of the selected project", () => {
  it("names the folder, the data, the numbers, and what Enter does", async () => {
    const t = await open(WIDE)
    expect(t.pane()).toContain("Folder: ~/work/document-extractor")
    expect(t.pane()).toContain("Data: ~/.flywheel/projects/document-extractor-1a2b3c4d")
    expect(t.pane()).toContain("6 sessions · 11.0 GiB · last used 2d ago")
    expect(t.pane()).toContain("Enter starts a session in document-extractor.")
    expect(t.pane()).not.toContain("other lists")
  })

  it.each([
    { row: 1, says: ["flywheel · open", "1204 sessions · 52.4 GiB"] },
    { row: 2, says: ["relay · open in the dev Flywheel", "Its sessions and its size are not read yet", "No session can start here until the dev Flywheel closes relay."] },
    { row: 3, says: ["2 sessions · size cannot be read", "The data of app is in its folder, so it cannot get another one. Move or rename the folder itself. Flywheel finds it there."] },
    { row: 4, says: ["3 sessions wait in the project folder", "They join this project once it has ended.", "It is not in the other lists. It comes back there when you open it."] },
    { row: 5, says: ["old-site · folder gone", "1 session · 340.0 KiB · last used 3mo ago", "Enter gives old-site another folder."] },
  ])("says what is special about project $row", async ({ row, says }) => {
    const t = await open(WIDE)
    await t.act(() => t.view.selectRow(row))
    for (const text of says) expect(t.pane()).toContain(text)
  })

  it("keeps the end of a path that does not fit, because it names the folder", async () => {
    const root = "/home/me/Documents/GitHub/organisation/platform/services/ingest/deep-project-name"
    const deep = projectRow("deep", { label: "deep-project-name", root, data: { directory: `${root}/.flywheel`, moved: false, keepsFolder: true }, measured: { chats: 1, bytes: 1 } })
    const t = await open({ width: 80, height: 24 }, [deep])
    expect(t.line("Folder:")).toMatch(/ Folder: ….*\/services\/ingest\/deep-project-name +│$/)
    expect(t.line("Data:")).toMatch(/ Data: ….*\/ingest\/deep-project-name\/\.flywheel +│$/)
    const wide = await open(WIDE, [deep])
    expect(wide.pane()).not.toContain("…")
  })

  it("shows no yes that a click can give while the numbers are read, and what it knows of a folder that cannot be read", async () => {
    const t = await open(WIDE, [projectRow("blocked", { data: undefined })])
    expect(t.pane()).toContain("Folder: ~/work/blocked Flywheel cannot read this folder. Its sessions")
    expect(t.pane()).not.toContain("Data:")
    await t.ctrl("d")
    expect(t.pane()).toContain("Reading how many sessions it has and how large it is…")
    same(t.span("Delete data")?.fg, t.theme.textMuted)
    await t.click("Delete data")
    expect(t.requests).toEqual([])
    expect(t.frame()).toContain("> Cancel")
  })

  it("says why the last open failed, that a holder on another system can have ended, and why the home folder stays", async () => {
    const t = await open(WIDE, [
      projectRow("broken", { lastUsedAt: 3, state: { kind: "failed", error: "The disk is full" } }),
      projectRow("boxed", { lastUsedAt: 2, state: { kind: "held", by: "another-system" } }),
      projectRow("lost", { lastUsedAt: 1, folderGone: true, state: { kind: "held", by: "installed" } }),
      projectRow("me", { lastUsedAt: undefined, measured: { chats: 4 }, root: "/home/me", accountHome: true, data: { directory: "/home/me/.flywheel", moved: false, stays: { reason: "account-home" } } }),
    ])
    expect(t.line("broken")).toContain("open failed")
    expect(t.pane()).toContain("Could not open: The disk is full")
    same(t.span("Could not open")?.fg, t.theme.error)
    await t.press("down")
    expect(t.pane()).toContain("Enter opens boxed, where you can say that it has ended.")
    await t.press("down")
    expect(t.pane()).toContain("lost · folder gone · open in the installed Flywheel")
    await t.press("down")
    expect(t.pane()).toContain("me is your home folder. Its data is part of your Flywheel folder, so it stays.")
    expect(t.pane()).not.toContain("last used")
    // The size of its data is the size of the whole Flywheel folder, which no one reads.
    expect(t.pane()).toContain("4 sessions")
    expect(t.pane()).not.toContain("size")
    expect(t.line("> me")).toMatch(/> me +4 +- +- /)
  })
})

describe("the field for another folder", () => {
  it("shows what was typed, that it was sent, and the refusal in the error color", async () => {
    const t = await open(WIDE)
    await t.ctrl("r")
    expect(t.pane()).toContain("Give document-extractor another folder")
    expect(t.pane()).toContain("Type the path of a folder on this computer, or drop the folder here.")
    await t.type("/home/me/new")
    await t.press("return")
    expect(t.pane()).toContain("Connecting the folder…")
    await t.act(() => {})
    await t.answer({ kind: "refused", refusal: { kind: "no-directory" } })
    await t.act(() => {})
    expect(t.frame()).toContain("/home/me/new")
    expect(t.pane()).toContain("That is not an existing folder.")
    same(t.span("That is not")?.fg, t.theme.error)
  })
})